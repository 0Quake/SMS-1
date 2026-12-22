#include <M5Unified.h>
#include <utility/led/LED_Strip_Class.hpp>
#include "esp_dsp.h"
#include "esp_heap_caps.h"
#include <SPI.h>
#include <SD.h>
#include <Wire.h>
#include <WiFi.h>
#include <ESPmDNS.h>
#include <AsyncTCP.h>
#include <ESPAsyncWebServer.h>
#include <Preferences.h>
#include "esp_timer.h"
#include <TinyGPSPlus.h>

Preferences prefs;

M5Canvas canvas(&M5.Display);

#define SD_SPI_SCK_PIN  36
#define SD_SPI_MISO_PIN 35
#define SD_SPI_MOSI_PIN 37
#define SD_SPI_CS_PIN   4

AsyncWebServer server(80);
static AsyncWebSocketMessageHandler wsHandler;
static AsyncWebSocket ws("/ws", wsHandler.eventHandler());

const char MDNS_NAME[] = "sms1";          //domain name
#define WIFI_SSID "SMS-1 Seismometer AP"  //Wi-Fi SSID
#define WIFI_PWD "drZ21Y8U9qaT"           //Wi-Fi Password
const IPAddress ip(192, 168, 4, 1);       //LocalIP
const IPAddress subnet(255, 255, 255, 0); //SubnetMask

constexpr uint32_t COLOR_DarkBG   = 0x181818U; // ヘッダ・波形背景
constexpr uint32_t COLOR_LightBG  = 0x282931U; // 画面背景
constexpr uint32_t COLOR_BtnBG    = 0x282931U; // ボタン背景
constexpr uint32_t COLOR_BtnBD    = 0x4d4f5aU; // ボタン枠線
constexpr uint32_t COLOR_GrayText = 0xe0e0e0U; // ボタン文字・グレー文字
constexpr uint32_t COLOR_Grid     = 0x3a3a3dU; // 波形グリッド
constexpr uint32_t COLOR_White    = 0xFFFFFFU; // 白
constexpr uint32_t COLOR_Black    = 0x000000U; // 黒
constexpr long SLEEP_TIMEOUT_MS   = 30000;  // 自動スリープまでの無操作時間[ms]

constexpr int32_t MENU_BTN_W  = 145;
constexpr int32_t MENU_BTN_H  = 54;
constexpr int32_t MENU_BTN_X1 = 10;
constexpr int32_t MENU_BTN_X2 = 165;
constexpr int32_t MENU_BTN_Y1 = 35;
constexpr int32_t MENU_BTN_Y2 = 99;


const int sample_num = 6000;
const int margin = 32; // 読んでいる途中にその値が更新、が無いように32samplesの余裕を持たせる
const int buffer_num = sample_num + margin;
const int FFT_num = 8192;
constexpr float SAMPLING_FREQUENCY = 100;
constexpr int WAVE_SAMPLES = (int)SAMPLING_FREQUENCY * 10; // 直近10秒のサンプル数
alignas(16) float fft_buf[FFT_num * 2];
alignas(16) float fft_w[FFT_num];

// 1000Hz FIFO -> 100Hz 間引き用 FIR LPF (Blackman窓, 0-30Hzフラット)
constexpr int   FIR_TAPS     = 141;
constexpr float FIR_FS       = 1000.0f;
constexpr float FIR_FC       = 50.0f;
constexpr int   RING_1K_SIZE = 256;
constexpr int   RING_1K_MASK = RING_1K_SIZE - 1;
float fir_coeff[FIR_TAPS];
float ring_1k_x[RING_1K_SIZE];
float ring_1k_y[RING_1K_SIZE];
float ring_1k_z[RING_1K_SIZE];
int   ring_1k_head = 0;
bool  ring_1k_initialized = false;

float *Filter_const;//FFTした後の値にかけるフィルタ値用の変数(震度計算に特有のフィルタ値)
float *result;//ベクトル合成後の加速度を格納する変数

volatile int current_index = -1;
volatile int32_t pending_client_id = -1;
SemaphoreHandle_t i2cMutex = NULL;
SemaphoreHandle_t wsMutex = NULL;
portMUX_TYPE indexMux = portMUX_INITIALIZER_UNLOCKED;
portMUX_TYPE sleepMux = portMUX_INITIALIZER_UNLOCKED;
portMUX_TYPE timeMux = portMUX_INITIALIZER_UNLOCKED;
int64_t sys_time_offset_us = 0;
portMUX_TYPE gpsMux = portMUX_INITIALIZER_UNLOCKED;

//GNSS関係定義
constexpr int      GPS_RX_PIN            = 18;        // Port C 白
constexpr int      GPS_TX_PIN            = 17;        // Port C 黄
constexpr uint32_t GPS_BAUD              = 115200;
constexpr int64_t  GPS_NMEA_DELAY_US     = 24000LL;   // NMEA出力遅延補正（実験地24ms）
constexpr int64_t  GPS_FIX_TIMEOUT_US    = 5000000LL; // 位置破棄タイムアウト
constexpr int64_t  GPS_RESYNC_INTERVAL_US= 600000000LL; // 10分
constexpr int      GPS_SYNC_MEDIAN_N     = 5;

HardwareSerial gpsSerial(2);
TinyGPSPlus gps;

struct GpsFixData {
  bool     timeSynced;
  bool     hasFix;
  int64_t  lastFixRawUs;
  int64_t  lastSyncRawUs;
  int64_t  lastRxRawUs;
  int32_t  lat_e7;
  int32_t  lon_e7;
  int32_t  alt_mm;
  uint8_t  sats;
  uint16_t hdop_e2;
};
GpsFixData gps_state = {};
bool sd_mounted = false;
float *x_hist0;
float *y_hist0;
const float invFFT = 1.0f / FFT_num;
float *z_hist0;
int64_t *ts_hist0_us = nullptr;

float *x_highpass;
float *y_highpass;
float *z_highpass;

volatile uint8_t current_brightness = 255;

struct AccData {
    float x;
    float y;
    float z;
};

#define MAX_SEND_SAMPLES 200
#define WS_HEADER_LEN    32
#define WS_FLAG_HISTORY  0x01
#define WS_FLAG_GPS_FIX  0x02
struct WSPacket {
    uint8_t  sensorId;    //  0: センサーID (0 or 1)
    uint8_t  dt[7];       //  1..7: 西暦上2桁、下2桁、月～秒
    uint16_t ms;          //  8..9: ミリ秒 (0..999)
    uint8_t  sequence;    // 10: 循環する通し番号
    uint8_t  flags;       // 11: 0x01:HISTORY, 0x02:GPS_FIX
    uint8_t  timeSource;  // 12: 時刻ソース (0: RTC/内部, 1: GNSS)
    uint8_t  gpsSats;     // 13: 測位衛星数 (0=未測位/なし)
    uint16_t hdop_e2;     // 14..15: HDOP × 100
    int32_t  lat_e7;      // 16..19: 緯度 × 1e7 (未測位時 0)
    int32_t  lon_e7;      // 20..23: 経度 × 1e7 (未測位時 0)
    int32_t  alt_mm;      // 24..27: 高度 mm (未測位時 0)
    uint8_t  reserved[4]; // 28..31: 将来予約
    AccData  data[MAX_SEND_SAMPLES];
};
static_assert(offsetof(WSPacket, data) == WS_HEADER_LEN, "WSPacket header must be 32 bytes");

struct ShindoStruct {
  const char* grade;
  uint32_t color;
  uint32_t background;
};

volatile unsigned long lastInteractionTime = 0;
volatile bool sleeping = false;

LGFX_Button qrBtn, menuBtn, backBtn;
LGFX_Button wifiBtn, briBtn, sleepBtn, ledBtn;

enum ScreenMode { SCREEN_SUMMARY, SCREEN_QR, SCREEN_MENU };
volatile ScreenMode screen_mode = SCREEN_SUMMARY;
enum WaveformAxis { NS, EW, UD };
volatile WaveformAxis current_axis = UD;
volatile bool wifi_enabled  = true;
volatile bool sleep_enabled = true;
volatile bool led_enabled   = true;
bool svr_started = false;

void setup() {
  Serial.begin(115200);

  auto cfg = M5.config();
  cfg.internal_imu = false; // 内臓IMUを初期化しない
  cfg.internal_spk = false; // スピーカーを初期化しない
  M5.begin(cfg);
  M5.Power.begin();
  initSystemTimeFromRTC();
  gpsSerial.setRxBufferSize(1024);
  gpsSerial.begin(GPS_BAUD, SERIAL_8N1, GPS_RX_PIN, GPS_TX_PIN);

  prefs.begin("sms1", false);
  wifi_enabled       = prefs.getBool("wifi", true);
  current_brightness = prefs.getUChar("bri", 255);
  sleep_enabled      = prefs.getBool("sleep", true);
  led_enabled        = prefs.getBool("led", true);

  M5.Display.setColorDepth(24);
  M5.Display.setBrightness(current_brightness);
  show_sprite();

  // M5GO Bottom2のLEDを初期化
  init_Base();

  // メモリ描画領域の初期設定（スプライト）
  canvas.setColorDepth(24);
  if (!canvas.createSprite(M5.Display.width(), M5.Display.height())) {
    die("Error: Display Alloc Failed");
  }

  //↓メモリ確保
  x_hist0 = (float*) ps_calloc( buffer_num, sizeof(float) );
  y_hist0 = (float*) ps_calloc( buffer_num, sizeof(float) );
  z_hist0 = (float*) ps_calloc( buffer_num, sizeof(float) );
  ts_hist0_us = (int64_t*) ps_calloc( buffer_num, sizeof(int64_t) );

  x_highpass = (float*) ps_calloc( sample_num, sizeof(float) );
  y_highpass = (float*) ps_calloc( sample_num, sizeof(float) );
  z_highpass = (float*) ps_calloc( sample_num, sizeof(float) );
  
  if (dsps_gen_w_r2_fc32(fft_w, FFT_num) != ESP_OK ||
      dsps_bit_rev_fc32(fft_w, FFT_num >> 1) != ESP_OK) {
    die("Error: FFT Init Failed");
  }

  result = (float*) calloc( FFT_num, sizeof(float) );
  Filter_const = (float*) calloc( FFT_num, sizeof(float) );
  if (!x_hist0 || !y_hist0 || !z_hist0 || !ts_hist0_us ||
      !x_highpass || !y_highpass || !z_highpass ||
      !result || !Filter_const) {
    die("Error: Memory Alloc Failed");
  }
  //↑メモリ確保

  i2cMutex = xSemaphoreCreateMutex();
  wsMutex = xSemaphoreCreateMutex();
  if (!i2cMutex || !wsMutex) {
    die("Error: Mutex Init Failed");
  }

  //センサー接続の初期化
  init_fir_coeffs();
  init_ADXL();

	xTaskCreatePinnedToCore(//センサータスク
    sensorTask,
    "SensorTask",
    4096,
    NULL,
    5,//高優先度
    NULL,
    1//コア1（loop()とセンサータスクのみ割り当てでジッター抑制）
  );

  //SDとの通信初期化
  SPI.begin(SD_SPI_SCK_PIN, SD_SPI_MISO_PIN, SD_SPI_MOSI_PIN, SD_SPI_CS_PIN);
  sd_mounted = SD.begin(SD_SPI_CS_PIN, SPI, 16000000);

  calc_Filter_const();

  // アクセスポイント設定・サーバー(HTTP/WS)初期化
  if (wifi_enabled) {
    startWiFiAP();
    init_svr();
    svr_started = true;
  }

  //画面表示・イベントを初期化（スプライトを上書き）
  init_display();

  //WebSocketタスクを登録
  xTaskCreatePinnedToCore(
    wsTask,
    "WSTask",
    4096,
    NULL,
    1,//中優先度
    NULL,
    0                 // 実行するコア（0 = PRO_CPU）
  );

  //タッチ監視タスクを登録
  xTaskCreatePinnedToCore(
    TouchTask,
    "TouchTask",
    8192,
    NULL,
    2,//低優先度
    NULL,
    0                 // 実行するコア（0 = PRO_CPU）
  );
}

void loop() {
  pollGps();
  static bool curr_sleeping = false;
  static uint8_t curr_brightness = current_brightness;
  static ScreenMode curr_screen_mode = SCREEN_SUMMARY;
  static bool curr_wifi_enabled = wifi_enabled;
  static bool curr_sleep_enabled = sleep_enabled;
  static bool curr_led_enabled = led_enabled;
  static int BatteryLevel = 0;
  static m5::rtc_datetime_t rtc_now = {};
  static int prev_rtc_sec = -1;

  bool new_sleeping = sleeping;
  uint8_t new_brightness = current_brightness;
  ScreenMode new_screen_mode = screen_mode;
  bool new_wifi_enabled = wifi_enabled;
  bool new_sleep_enabled = sleep_enabled;
  bool new_led_enabled = led_enabled;

  bool bri_changed = false;
  if (i2cMutex != NULL && xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(20)) == pdTRUE) {
    //スリープ状態更新
    if (new_sleeping != curr_sleeping) {
      curr_brightness = sleep(new_sleeping);
      curr_sleeping = new_sleeping;
    }
    //画面輝度更新
    if (!new_sleeping && new_brightness != curr_brightness) {
      M5.Display.setBrightness(new_brightness);
      curr_brightness = new_brightness;
      prefs.putUChar("bri", new_brightness);
      bri_changed = true;
    }

    //電池残量・RTC時刻更新
    if (!new_sleeping) {
      BatteryLevel = M5.Power.getBatteryLevel();
      if (new_screen_mode == SCREEN_MENU) {
        rtc_now = getSystemDateTime();
      }
    }
    
    xSemaphoreGive(i2cMutex);
  }

  //設定変更の反映と不揮発保存
  bool settings_changed = false;
  if (new_wifi_enabled != curr_wifi_enabled) {
    if (wsMutex != NULL && xSemaphoreTake(wsMutex, portMAX_DELAY) == pdTRUE) {
      if (new_wifi_enabled) {
        startWiFiAP();
        if (!svr_started) {
          init_svr();
          svr_started = true;
        }
      } else {
        stopWiFiAP();
      }
      curr_wifi_enabled = new_wifi_enabled;
      xSemaphoreGive(wsMutex);
    }
    prefs.putBool("wifi", new_wifi_enabled);
    settings_changed = true;
  }
  if (new_sleep_enabled != curr_sleep_enabled) {
    curr_sleep_enabled = new_sleep_enabled;
    prefs.putBool("sleep", new_sleep_enabled);
    settings_changed = true;
  }
  if (new_led_enabled != curr_led_enabled) {
    curr_led_enabled = new_led_enabled;
    prefs.putBool("led", new_led_enabled);
    settings_changed = true;
  }

  uint32_t new_led_color = 0;
  if(!new_sleeping) {
    //タイトルバーの描画
    drawBattery(BatteryLevel);

    //画面モードごとの描画
    if (new_screen_mode == SCREEN_QR) {
      if (curr_screen_mode != SCREEN_QR || settings_changed) drawQR(new_wifi_enabled);
    } else if (new_screen_mode == SCREEN_MENU) {
      if (curr_screen_mode != SCREEN_MENU || settings_changed || bri_changed) {
        drawMenu(new_wifi_enabled, new_brightness, new_sleep_enabled, new_led_enabled, rtc_now);
        prev_rtc_sec = rtc_now.time.seconds;
      } else if (rtc_now.time.seconds != prev_rtc_sec) {
        drawMenuClock(rtc_now);
        prev_rtc_sec = rtc_now.time.seconds;
      }
    } else {
      new_led_color = drawSummary(curr_screen_mode != SCREEN_SUMMARY);
    }

    canvas.pushSprite(&M5.Display, 0, 0);
    curr_screen_mode = new_screen_mode;
  } else {
    curr_screen_mode = SCREEN_SUMMARY;
  }

  if (!new_led_enabled) new_led_color = 0;

  //LEDの色変更
  static uint32_t curr_led_color = 0;
  if (new_led_color != curr_led_color) {
    M5.Led.setAllColor(new_led_color);
    curr_led_color = new_led_color;
  }

  // WebSocketのクリーンアップ
  if (curr_wifi_enabled && wsMutex != NULL && xSemaphoreTake(wsMutex, pdMS_TO_TICKS(10)) == pdTRUE) {
    ws.cleanupClients();
    xSemaphoreGive(wsMutex);
  }

  //ディレイ　更新の必要があればすぐに次のループへ
  for (int i = 0; i < 5; i++) {
    if (sleeping != curr_sleeping) break;
    if (!sleeping && (current_brightness != curr_brightness || screen_mode != curr_screen_mode ||
                      wifi_enabled != curr_wifi_enabled || sleep_enabled != curr_sleep_enabled ||
                      led_enabled != curr_led_enabled)) break;
    delay(50);
  }
}


//
//   初期化
//

//待機画面表示
void show_sprite() {
  M5.Display.fillScreen(COLOR_LightBG);
  M5.Display.setTextColor(COLOR_White, COLOR_LightBG);
  M5.Display.setTextSize(0.5f);
  M5.Display.drawCentreString("SMS-1 Seismometer", 160, 100, &fonts::FreeSansBold24pt7b); // (文字列, x座標, y座標, フォント番号)
  M5.Display.setTextSize(1.0f);
  M5.Display.drawCentreString("Booting...", 160, 138, &fonts::lgfxJapanGothicP_12); // (文字列, x座標, y座標, フォント番号)
}

// M5GO Bottom2のRGBLED(GPIO5)を初期化
void init_Base() {
  auto bus = std::make_shared<m5::LedBus_RMT>();
  bus->setConfig({ .pin_data = 5 });
  auto strip = std::make_shared<m5::LED_Strip_Class>();
  strip->setBus(bus);
  strip->setConfig({ .led_count = 10 });
  M5.Led.setLedInstance(strip);
  M5.Led.begin();
  M5.Led.setBrightness(50);
  M5.Led.setAllColor((uint32_t)0);//既に光ってるかもしれないのでリセット
}

// 1000Hz -> 100Hz ダウンサンプリング用 FIR LPF係数（Blackman窓）
void init_fir_coeffs() {
  const int M = (FIR_TAPS - 1) / 2;
  const float fc_norm = FIR_FC / FIR_FS;
  float sum = 0.0f;

  for (int k = 0; k < FIR_TAPS; k++) {
    int n = k - M;
    float h;
    if (n == 0) {
      h = 2.0f * fc_norm;
    } else {
      float x = 2.0f * (float)M_PI * fc_norm * (float)n;
      h = sinf(x) / ((float)M_PI * (float)n);
    }

    float ratio = (float)k / (float)(FIR_TAPS - 1);
    float w = 0.42f
            - 0.50f * cosf(2.0f * (float)M_PI * ratio)
            + 0.08f * cosf(4.0f * (float)M_PI * ratio);

    fir_coeff[k] = h * w;
    sum += fir_coeff[k];
  }

  for (int k = 0; k < FIR_TAPS; k++) {
    fir_coeff[k] /= sum;
  }
}

//ADXL355の接続初期化
void init_ADXL() {
  pinMode(1, INPUT_PULLUP);
  pinMode(2, INPUT_PULLUP);

  Wire.setBufferSize(256); // レジスタキャッシュに貯めて読むためにI2Cバッファ拡張
  Wire.begin(2, 1);        // I2C通信端子指定(SDA, SCL)
  Wire.setClock(400000);   // 400kHz Fast Mode
  Wire.setTimeOut(50);     // タイムアウト 50ms

  //デバイスID確認（電源安定待ちを兼ねたリトライ：通常時は1回で通過）
  bool ok = false;
  for (int i = 0; i < 10; i++) {
    writeADXL(0x2F, 0x52); // リセット（スタンバイ）
    delay(5);              // リセット待ち
    if (readADXL(0x00) == 0xAD) {
      ok = true;
      break;
    }
    delay(100);            // 失敗時のみ電源安定待ち（最大約1秒）
  }
  if (!ok) {
    die("Error: Sensor Unavailable");
  }

  writeADXL(0x28, 0x02); // ODR 1000Hz / LPF 250Hz / HPF OFF
  writeADXL(0x2C, 0x02); // ±4g レンジ
  writeADXL(0x2D, 0x00); // 測定開始
}

//サーバーの初期化
void init_svr() {
  //HTTPサーバー登録
  server.serveStatic("/", SD, "/").setDefaultFile("index.html");

  //WebSocket接続管理
  wsHandler.onConnect([](AsyncWebSocket *server, AsyncWebSocketClient *client) {
    //WS接続過多をブロック
    constexpr size_t MAX_WS_CLIENTS = 5;
    if (server->count() > MAX_WS_CLIENTS) {
      client->close(1008, "Too many clients");
      return;
    }

    //接続直後に過去60秒分の履歴送信を予約
    pending_client_id = (int32_t)client->id();
  });

  //WebSocket受信イベント
  wsHandler.onMessage([](AsyncWebSocket *server, AsyncWebSocketClient *client, const uint8_t *data, size_t len) {
    if (len == 0 || len >= 32) return; // 不正データをはじく
    char msg[32];
    memcpy(msg, data, len);
    msg[len] = '\0';//データ終わりをマーク

    if(strncmp(msg, "CALIBTIME", 9) == 0 && len == 23){
      int year, month, day, hour, minute, second;

      //頭9文字無視、各変数に代入
      if (sscanf(msg + 9, "%4d%2d%2d%2d%2d%2d", &year, &month, &day, &hour, &minute, &second) == 6) {
        setRTC(year, month, day, hour, minute, second);
      }
    } 
  });

  server.addHandler(&ws);
  server.begin();
}

void init_display() {
  canvas.fillScreen(COLOR_LightBG);

  //タイトルバー
  canvas.fillRect(0, 0, 320, 24, COLOR_DarkBG);
  canvas.setTextSize(1);              // テキストサイズ倍率(整数で指定)
  canvas.setTextColor(COLOR_White, COLOR_DarkBG);
  canvas.drawString("SMS-1 Seismometer", 6, 4, &fonts::lgfxJapanGothicP_16);

  //ボタンイベント
  qrBtn.initButtonUL  (&canvas,  19, 170,  45, 49, COLOR_BtnBD, COLOR_BtnBG, COLOR_GrayText, "QR");
  menuBtn.initButtonUL(&canvas, 256, 170,  45, 49, COLOR_BtnBD, COLOR_BtnBG, COLOR_GrayText, "Menu");
  backBtn.initButtonUL(&canvas, 256, 170,  45, 49, COLOR_BtnBD, COLOR_BtnBG, COLOR_GrayText, "");
  wifiBtn.initButtonUL(&canvas, MENU_BTN_X1, MENU_BTN_Y1, MENU_BTN_W, MENU_BTN_H, COLOR_BtnBD, COLOR_BtnBG, COLOR_GrayText, "");
  briBtn.initButtonUL (&canvas, MENU_BTN_X2, MENU_BTN_Y1, MENU_BTN_W, MENU_BTN_H, COLOR_BtnBD, COLOR_BtnBG, COLOR_GrayText, "");
  sleepBtn.initButtonUL(&canvas, MENU_BTN_X1, MENU_BTN_Y2, MENU_BTN_W, MENU_BTN_H, COLOR_BtnBD, COLOR_BtnBG, COLOR_GrayText, "");
  ledBtn.initButtonUL  (&canvas, MENU_BTN_X2, MENU_BTN_Y2, MENU_BTN_W, MENU_BTN_H, COLOR_BtnBD, COLOR_BtnBG, COLOR_GrayText, "");
  LGFX_Button* btns[] = { &qrBtn, &menuBtn, &backBtn, &wifiBtn, &briBtn, &sleepBtn, &ledBtn };
  for (auto* b : btns) b->setDrawCb(drawBtnCb);
}

void drawBtnCb(LovyanGFX *gfx, int32_t x, int32_t y, int32_t w, int32_t h, bool invert, const char* long_name) {
  uint32_t fill = invert ? COLOR_GrayText : COLOR_BtnBG;
  gfx->fillRoundRect(x, y, w, h, 4, fill);
  gfx->drawRoundRect(x, y, w, h, 4, COLOR_BtnBD);
  gfx->setTextColor(invert ? COLOR_BtnBG : COLOR_GrayText, fill);
  gfx->setTextDatum(MC_DATUM);
  gfx->drawString(long_name ? long_name : "", x + w / 2, y + h / 2);
  gfx->setTextDatum(0);
}


//
//画面描画
//

//電池残量の描画
void drawBattery(int batteryLevel) {
  canvas.setTextColor(COLOR_White, COLOR_DarkBG);
  canvas.setTextPadding(80);//桁数変化で左に残るのを防止
  canvas.drawRightString("Bat."+String(batteryLevel)+"%", 314, 4, &fonts::lgfxJapanGothicP_16);
  canvas.setTextPadding(0);
}

//サマリー画面の描画・各種指標の計算
uint32_t drawSummary(bool force_shindo) {
  static bool shindo_bypass = false;

  prepareWaveforms();

  //画面表示用波形の選択
  const char* axisLabels[] = { "NS", "EW", "UD" };
  float*      axisWaves[]  = { y_highpass, x_highpass, z_highpass };
  const char* axisLabel = axisLabels[current_axis];//当軸名文字列
  float*      wavePtr   = axisWaves[current_axis]; //当軸の波形
      
  //PGA(3d,選択軸)計算
  float PGA    = 0;
  float PGA_1AX = 0;
  for (int i = sample_num - WAVE_SAMPLES; i < sample_num; i++) {
    float GA     = x_highpass[i]*x_highpass[i] + y_highpass[i]*y_highpass[i] + z_highpass[i]*z_highpass[i];//ベクトル合成のsqrt()はあとでやる
    float GA_1AX = wavePtr[i]*wavePtr[i];
    if(PGA     < GA    ) { PGA     = GA; }
    if(PGA_1AX < GA_1AX) { PGA_1AX = GA_1AX; }
  }
  PGA     = sqrt(PGA);
  PGA_1AX = sqrt(PGA_1AX);

  //詳細情報
  canvas.setTextFont(&fonts::lgfxJapanGothicP_16);
  canvas.fillRect(0, 25, 320, 215, COLOR_LightBG);
  canvas.setTextColor(COLOR_GrayText);
  canvas.setCursor(10, 130);
  canvas.printf("PGA_10s: %.2fgal", PGA);

  //震度の計算（間引く）
  static float shindo_n = -99.0f;
  if(!shindo_bypass || force_shindo){
    shindo_n = calc_shindo(x_highpass, y_highpass, z_highpass);
  }
  shindo_bypass = !shindo_bypass;

  ShindoStruct shindo = convert_shindo(shindo_n);

  //震度カード
  canvas.fillRoundRect(81, 160, 158, 70, 7, shindo.background);
  canvas.setTextColor(shindo.color);

  canvas.drawString("震度", 95, 194);
  canvas.drawCentreString(shindo.grade, 160, 175, &fonts::FreeSansBold24pt7b);
          
  canvas.setTextFont(&fonts::lgfxJapanGothicP_16);
  canvas.setCursor(190, 195);
  if (shindo_n <= -10.0f) {
    canvas.print("(-.-)");
  } else {
    canvas.printf("(%.1f)", shindo_n);
  }

  //波形エリア
  drawWaveform(
    wavePtr, //当軸の波形
    PGA_1AX,   //当軸のPGA
    axisLabel  //当軸の名前
  );

  //操作ボタン類
  canvas.setTextFont(&fonts::lgfxJapanGothicP_16);
  qrBtn.drawButton(false, "QR");
  canvas.setTextFont(&fonts::lgfxJapanGothicP_12);
  menuBtn.drawButton(false, "Menu");

  return (shindo_n >= 2.5f) ? shindo.background : 0;
}

//QR画面の描画
void drawQR(bool wifiOn) {
  canvas.fillRect(0, 25, 320, 215, COLOR_LightBG);

  if (wifiOn) {
    // 左 (Wi-Fi, V4, 99x99）
    canvas.fillRect(22, 50, 120, 120, COLOR_White);
    canvas.qrcode("WIFI:T:WPA;S:" + String(WIFI_SSID) + ";P:" + String(WIFI_PWD) + ";;", 32, 60, 99, 4);

    // 右 (URL, V2, 100x100）
    canvas.fillRect(178, 50, 120, 120, COLOR_White);
    canvas.qrcode("http://" + String(MDNS_NAME) + ".local", 188, 60, 100, 2);

    // 真ん中の右矢印
    canvas.setTextColor(COLOR_GrayText, COLOR_LightBG);
    canvas.drawCentreString("→", 160, 102, &fonts::lgfxJapanGothicP_16);
  } else {
    canvas.setTextColor(COLOR_White, COLOR_LightBG);
    canvas.drawCentreString("Wi-Fi OFF", 160, 102, &fonts::lgfxJapanGothicP_16);
  }

  // 下部ヒント
  canvas.setTextColor(COLOR_GrayText, COLOR_LightBG);
  canvas.drawCentreString("Tap to return", 160, 208, &fonts::lgfxJapanGothicP_12);
}

//設定メニューボタンの描画（左：項目名、右：現在値）
void drawMenuBtn(LGFX_Button& btn, int32_t x, int32_t y,
                 const char* title, const char* value, bool color_active = false) {
  (void)btn;
  constexpr int32_t PAD = 10;

  uint32_t valColor = color_active ? COLOR_BtnBG : COLOR_GrayText; 
  uint32_t bgColor =  color_active ? COLOR_GrayText : COLOR_BtnBG;

  canvas.fillRoundRect(x, y, MENU_BTN_W, MENU_BTN_H, 4, bgColor);
  canvas.drawRoundRect(x, y, MENU_BTN_W, MENU_BTN_H, 4, COLOR_BtnBD);

  int32_t cy = y + MENU_BTN_H / 2;
  canvas.setTextFont(&fonts::lgfxJapanGothicP_16);

  canvas.setTextColor(valColor, bgColor);
  canvas.setTextDatum(ML_DATUM);
  canvas.drawString(title, x + PAD, cy);

  canvas.setTextDatum(MR_DATUM);
  canvas.drawString(value, x + MENU_BTN_W - PAD, cy);

  canvas.setTextDatum(0);
}

//メニュー画面下部のRTC/GNSS時刻＋ステータス2行描画（Prevボタンと上下中央揃え）
void drawMenuClock(const m5::rtc_datetime_t& rt) {
  GpsFixData g;
  portENTER_CRITICAL(&gpsMux);
  g = gps_state;
  portEXIT_CRITICAL(&gpsMux);

  int64_t now_us = esp_timer_get_time();
  bool fix_alive = g.hasFix && (now_us - g.lastFixRawUs <= GPS_FIX_TIMEOUT_US);
  bool rx_alive  = (g.lastRxRawUs > 0) && (now_us - g.lastRxRawUs <= GPS_FIX_TIMEOUT_US);
  const char* srcTag = !g.timeSynced ? "RTC" : (fix_alive ? "GNSS" : "GNSS*");

  char line1[32];
  snprintf(line1, sizeof(line1), "%04d/%02d/%02d %02d:%02d:%02d (%s)",
           rt.date.year, rt.date.month, rt.date.date,
           rt.time.hours, rt.time.minutes, rt.time.seconds, srcTag);

  char gnssStr[16];
  if (fix_alive)     snprintf(gnssStr, sizeof(gnssStr), "%u sat", g.sats);
  else if (rx_alive) snprintf(gnssStr, sizeof(gnssStr), "NoFix");
  else               snprintf(gnssStr, sizeof(gnssStr), "-");

  char line2[40];
  if (wifi_enabled) snprintf(line2, sizeof(line2), "GNSS: %s  WebUI: %zu", gnssStr, ws.count());
  else              snprintf(line2, sizeof(line2), "GNSS: %s  WebUI: -", gnssStr);

  canvas.fillRect(MENU_BTN_X1, 170, 238, 49, COLOR_LightBG);
  canvas.setTextDatum(ML_DATUM);
  canvas.setTextColor(COLOR_GrayText, COLOR_LightBG);

  canvas.setTextFont(&fonts::lgfxJapanGothicP_16);
  canvas.drawString(line1, MENU_BTN_X1, 184);

  canvas.setTextFont(&fonts::lgfxJapanGothicP_12);
  canvas.drawString(line2, MENU_BTN_X1, 205);

  if (!sd_mounted) {
    canvas.setTextDatum(MR_DATUM);
    canvas.setTextColor(0xEF4444U, COLOR_LightBG);
    canvas.drawString("NO SD!", MENU_BTN_X1 + 236, 205);
  }
  canvas.setTextDatum(0);
}

//設定メニュー画面の描画
void drawMenu(bool wifiOn, uint8_t bri, bool sleepOn, bool ledOn, const m5::rtc_datetime_t& rt) {
  canvas.fillRect(0, 25, 320, 215, COLOR_LightBG);

  const char* briStr = (bri < 100) ? "Low" : (bri < 200) ? "Mid" : "High";

  drawMenuBtn(wifiBtn,  MENU_BTN_X1, MENU_BTN_Y1, "WiFi",  wifiOn  ? "ON" : "OFF", wifiOn);
  drawMenuBtn(briBtn,   MENU_BTN_X2, MENU_BTN_Y1, "Disp",  briStr, false);
  drawMenuBtn(sleepBtn, MENU_BTN_X1, MENU_BTN_Y2, "Sleep", sleepOn ? "ON" : "OFF", sleepOn);
  drawMenuBtn(ledBtn,   MENU_BTN_X2, MENU_BTN_Y2, "LED",   ledOn   ? "ON" : "OFF", ledOn);

  drawMenuClock(rt);

  canvas.setTextFont(&fonts::lgfxJapanGothicP_12);
  backBtn.drawButton(false, "Prev");
}

//Wi-Fi AP起動・停止
void startWiFiAP() {
  WiFi.mode(WIFI_AP);
  WiFi.softAP(WIFI_SSID, WIFI_PWD);
  WiFi.softAPConfig(ip, ip, subnet);
  int dns_retry = 0;
  while (!MDNS.begin(MDNS_NAME) && dns_retry < 10) {
    delay(100);
    dns_retry++;
  }
}

void stopWiFiAP() {
  MDNS.end();
  ws.closeAll();
  ws.cleanupClients();
  WiFi.softAPdisconnect(true);
  WiFi.mode(WIFI_OFF);
}

//波形の下処理（サマリー画面用）
void prepareWaveforms(){
  int local_current_index;

  portENTER_CRITICAL(&indexMux);
  local_current_index = current_index;
  portEXIT_CRITICAL(&indexMux);

  if (local_current_index < 0) return;

  //加速度配列を時刻歴に並び替え（余白付きリングバッファのためリトライ不要）
  sort_waveform(x_hist0, x_highpass, sample_num, buffer_num, local_current_index);
  sort_waveform(y_hist0, y_highpass, sample_num, buffer_num, local_current_index);
  sort_waveform(z_hist0, z_highpass, sample_num, buffer_num, local_current_index);

  //直流成分除去
  DCRemoval(x_highpass, sample_num);
  DCRemoval(y_highpass, sample_num);
  DCRemoval(z_highpass, sample_num);
}

//波形表示
void drawWaveform(float *waveform, float Peak, const char* axis) {
  //縦範囲：35～中心75～115
  //横範囲：35～中心160～285
  canvas.setClipRect(10, 35, 300, 80);//描画範囲を限定（保険）
  canvas.fillRoundRect(10, 35, 300, 80, 4, COLOR_DarkBG);

  //縦横目盛り線描画
  canvas.setColor(COLOR_Grid);
  canvas.drawLine(35, 75, 285, 75);
  for (int i = 0; i <= 10; i++) {
    int x = 35 + i * (250 / 10);
    canvas.drawLine(x, 35+5, x, 115-5);
  }

  //波形描画
  canvas.setColor(COLOR_White);
  int X0 = 0;
  int Y0 = 0;
  float scale = max(10.0f, powf(10.0f, ceilf(log10f(Peak))));//対数を切り上げでスケール算出

  for (int i = 0; i < 250; i++) {
    float *p = &waveform[sample_num - WAVE_SAMPLES + i * 4];
    float peak = p[0];
    if (fabsf(p[1]) > fabsf(peak)) peak = p[1];
    if (fabsf(p[2]) > fabsf(peak)) peak = p[2];
    if (fabsf(p[3]) > fabsf(peak)) peak = p[3];
    int x = 35 + i;
    int y = -int(peak / scale * 37) + 75;
    if(0 < i) canvas.drawLine(X0, Y0, x, y);
    X0 = x;
    Y0 = y;
  }

  canvas.setTextFont(&fonts::lgfxJapanGothicP_12);

  //左下キャプション
  canvas.setTextColor(COLOR_GrayText, COLOR_DarkBG);
  canvas.setTextDatum(BL_DATUM);
  canvas.drawString("-10s", 38, 112);

  //左右キャプション
  canvas.setRotation(1);
  canvas.setTextDatum(MC_DATUM);//中央合わせ
  canvas.setTextColor(COLOR_GrayText);
  canvas.drawString(axis, 75, 320 - 24);//"UD","NS"とか
  canvas.drawString("±" + String(scale, 0) + "gal", 75, 320 - 296);

  // 基準を戻す
  canvas.setRotation(0);
  canvas.setTextDatum(0);
  //描画範囲限定を解除
  canvas.clearClipRect();
}

//画面に表示する波形の軸を変更
void switch_axis() {
  //UD->NS->EW->UD...の順に変える
  current_axis = (WaveformAxis)((current_axis + 1) % 3);
}

//
//   ネットワーク
//

//WebSocketパケットのヘッダ作成
void make_ws_header(WSPacket* packet, uint8_t sensorId, uint8_t sequence, uint8_t flags, int64_t sample_us) {
    if (sample_us < 0) sample_us = 0;
    time_t sec = (time_t)(sample_us / 1000000LL);
    uint16_t ms = (uint16_t)((sample_us % 1000000LL) / 1000LL);
    struct tm t;
    localtime_r(&sec, &t);
    int year = t.tm_year + 1900;

    packet->sensorId   = sensorId;
    packet->dt[0]      = (uint8_t)(year / 100);//西暦上2桁
    packet->dt[1]      = (uint8_t)(year % 100);//西暦下2桁
    packet->dt[2]      = (uint8_t)(t.tm_mon + 1);
    packet->dt[3]      = (uint8_t)t.tm_mday;
    packet->dt[4]      = (uint8_t)t.tm_hour;
    packet->dt[5]      = (uint8_t)t.tm_min;
    packet->dt[6]      = (uint8_t)t.tm_sec;
    GpsFixData g;
    portENTER_CRITICAL(&gpsMux);
    g = gps_state;
    portEXIT_CRITICAL(&gpsMux);
    bool fix_alive = g.hasFix && (esp_timer_get_time() - g.lastFixRawUs <= GPS_FIX_TIMEOUT_US);

    packet->ms         = ms;
    packet->sequence   = sequence;
    packet->flags      = flags | (fix_alive ? WS_FLAG_GPS_FIX : 0);
    packet->timeSource = g.timeSynced ? 1 : 0;
    packet->gpsSats    = fix_alive ? g.sats : 0;
    packet->hdop_e2    = fix_alive ? g.hdop_e2 : 0;
    packet->lat_e7     = fix_alive ? g.lat_e7 : 0;
    packet->lon_e7     = fix_alive ? g.lon_e7 : 0;
    packet->alt_mm     = fix_alive ? g.alt_mm : 0;
    memset(packet->reserved, 0, sizeof(packet->reserved));
}

//WebSocketパケットの送信
void send_ws_packet(uint8_t sensorId, float* x, float* y, float* z, int& last_i, WSPacket* packet, uint8_t &sequence, int local_current_index) {
    //クライアントが居ない・WiFi無効時はマーカーだけ更新して終了
    if (!wifi_enabled || ws.count() == 0) {
      last_i = local_current_index;
      return;
    }

    int count = 0;
    int first_idx = -1;
    //前回送信位置から数え上げ、最新データまで
    while(last_i != local_current_index && count < MAX_SEND_SAMPLES){
      last_i = (last_i + 1) % buffer_num;//インクリメント＆buffer_numで折り返す
      if (first_idx < 0) first_idx = last_i;
      packet->data[count] = { x[last_i], y[last_i], z[last_i] };
      count++;
    }

    if (count == 0) return;

    sequence++;
    make_ws_header(packet, sensorId, sequence, 0, ts_hist0_us[first_idx]);

    //送信バイト数計算、バイナリ送信
    size_t packetSize = WS_HEADER_LEN + (count * sizeof(AccData));
    ws.binaryAll((uint8_t*)packet, packetSize);
}

//新規接続クライアントへ過去60秒分の履歴を分割一括送信（sequenceはインクリメントしない）
void send_ws_history(uint32_t client_id, uint8_t sensorId, float* x, float* y, float* z, int last_i, uint8_t sequence, int local_current_index) {
    if (last_i < 0) return;

    static WSPacket packet;
    int gap = (local_current_index - last_i + buffer_num) % buffer_num;
    int remaining = min(sample_num, buffer_num - gap);
    int idx = (last_i - remaining + 1 + buffer_num) % buffer_num;

    while (remaining > 0) {
      make_ws_header(&packet, sensorId, sequence, WS_FLAG_HISTORY, ts_hist0_us[idx]);

      int count = min(remaining, MAX_SEND_SAMPLES);
      for (int i = 0; i < count; i++) {
        packet.data[i] = { x[idx], y[idx], z[idx] };
        idx = (idx + 1) % buffer_num;
      }
      ws.binary(client_id, (uint8_t*)&packet, WS_HEADER_LEN + (count * sizeof(AccData)));
      remaining -= count;
    }
}

//WebSocket送信タスク
void wsTask(void *pvParameters){
  const TickType_t xDelay = pdMS_TO_TICKS(600);
  static int last_index0 = -1;
  static WSPacket Packet_Sensor0;
  static uint8_t sequence_Sensor0 = 0;

  while (true) {//600msごとに
    vTaskDelay(xDelay);

    int local_current_index;
    portENTER_CRITICAL(&indexMux);
    local_current_index = current_index;
    portEXIT_CRITICAL(&indexMux);

    int32_t target_client_id = pending_client_id;
    pending_client_id = -1;

    if (wsMutex != NULL && xSemaphoreTake(wsMutex, pdMS_TO_TICKS(50)) == pdTRUE) {
      //先に過去60秒分の履歴を新規クライアントへ送信（last_index0以前を送ることで次の通常パケットと連続させる）
      if (target_client_id >= 0) {
        send_ws_history((uint32_t)target_client_id, 0, x_hist0, y_hist0, z_hist0, last_index0, sequence_Sensor0, local_current_index);
      }
      send_ws_packet(0, x_hist0, y_hist0, z_hist0, last_index0, &Packet_Sensor0, sequence_Sensor0, local_current_index); 
      xSemaphoreGive(wsMutex);
    }
  }
}


//
//   信号処理
//

//DC成分除去
void DCRemoval(float *vData, uint16_t samples) {
  float *p = vData;
  float *end = vData + samples;

  // 1. 最初の非ゼロ要素までポインタを直接進める（ループ内のif文を排除）
  while (p < end && *p == 0.0f) {
    p++;
  }

  uint16_t valid_samples = end - p;
  if (valid_samples == 0) return;//データが空（ぜんぶ0）

  //合計計算
  float *p_sum = p;
  float mean = 0.0f;
  while (p_sum < end) {
    mean += *p_sum++;
  }
  
  mean /= valid_samples;

  while (p < end) {
    *p++ -= mean;//平均を引く
  }
}

//加速度波形を時刻歴に
void sort_waveform(float *arr, float *b, int length, int buf_len, int current_i) {
    if (current_i >= length - 1) {
        memcpy(b, arr + (current_i + 1 - length), length * sizeof(float));
    } else {
        int len2 = current_i + 1;
        int len1 = length - len2;
        memcpy(b, arr + (buf_len - len1), len1 * sizeof(float));
        if (len2 > 0) {
            memcpy(b + len1, arr, len2 * sizeof(float));
        }
    }
}


//
//   震度関連
//

//加速度波形から震度を計算
float calc_shindo(float *data_X,float *data_Y,float *data_Z){
  memset(result, 0, sample_num * sizeof(float));
  Apply_Filter_FFT(data_X, data_Y, result);
  Apply_Filter_FFT(data_Z, nullptr, result);

  int target_index = int(SAMPLING_FREQUENCY * 0.3) - 1;//0.3秒目

  std::nth_element(result, result + target_index, result + sample_num, std::greater<float>());//降順ソートのかわり

  // ターゲット値の取り出しと平方根
  float target_val = sqrt(result[target_index]);//0.3秒目の1データにのみベクトル合成のsqrt()をやる
  
  if (target_val <= 0.0f) return -99.0f;//-Inf回避
  
  float shindo = log10(target_val)*2.0f+0.94f;
  shindo = float(int(round(shindo * 100.0f) / 10.0f))/10.0f;

  return shindo;
}

//フィルター係数の事前計算
void calc_Filter_const(void){
  for(int i=0;i<FFT_num;i++){
    int i_tmp=i;
    if (i>FFT_num/2){//ナイキスト周波数以降の値は折り返し
      i_tmp=FFT_num-i;
    }
    if(i==0){//直流成分は除去する(後述のFCがZeroDivisionにならないよう、例外処理する)
      Filter_const[i]=0.0;
    }
    else{
      float freq=i_tmp*SAMPLING_FREQUENCY/(float)FFT_num;
      float y  = freq / 10.0f;
      float y2 = y * y;
      float FH=1/sqrtf(1.0f+0.694f*(y2)+0.241f*(y2*y2)+0.0557f*(y2*y2*y2)+0.009664f*(y2*y2*y2*y2)+0.00134f*(y2*y2*y2*y2*y2)+0.000155f*(y2*y2*y2*y2*y2*y2));
      float freq_ = freq/0.5f;
      float FL=sqrtf(1.0f-expf(-freq_*freq_*freq_));
      float FC=sqrtf(1.0f/freq);
      Filter_const[i]=FH*FL*FC;
    }
  }
}

//加速度をフーリエ変換して、フィルタをかけて、逆変換する関数 (ESP-DSP SIMD版)
IRAM_ATTR void Apply_Filter_FFT(float *dataR, float *dataI, float *out_sq) {
  // データ書き込み、虚部空ならゼロ埋め
  for (int i = 0; i < FFT_num; i++) {
    fft_buf[2 * i    ] = (i < sample_num                    ) ? dataR[i] : 0.0f;
    fft_buf[2 * i + 1] = (i < sample_num && dataI != nullptr) ? dataI[i] : 0.0f;
  }

  // FFT
  dsps_fft2r_fc32_aes3_(fft_buf, FFT_num, fft_w);
  dsps_bit_rev_fc32(fft_buf, FFT_num);

  // フィルタ、IFFTのための共役計算
  for (int i = 0; i < FFT_num; i++) {
    float f = Filter_const[i];
    fft_buf[2 * i]     *=  f;
    fft_buf[2 * i + 1] *= -f;//共役のために-
  }

  // IFFT（共役をFFT）
  dsps_fft2r_fc32_aes3_(fft_buf, FFT_num, fft_w);
  dsps_bit_rev_fc32(fft_buf, FFT_num);

  // IFFTのスケーリング（1/N）＋ 二乗和を直接蓄積
  for (int i = 0; i < sample_num; i++) {
    float r = fft_buf[2 * i] * invFFT;
    float sq = r * r;
    if (dataI != nullptr) {
      float im = fft_buf[2 * i + 1] * invFFT;
      sq += im * im;
    }
    out_sq[i] += sq;//最終x^2+y^2+z^2をするので、入力（結果配列）に実部と虚部の二乗を足す
  }
}

//震度の変換
ShindoStruct convert_shindo(float shindo) {
  if (shindo < 0.5) return {"0",  0xC2C3C5U, 0x505153U};
  if (shindo < 1.5) return {"1",  0x3D4059U, 0x9DAFC2U};
  if (shindo < 2.5) return {"2",  0x000106U, 0x597BABU};
  if (shindo < 3.5) return {"3",  0xD8D9EBU, 0x454882U};
  if (shindo < 4.5) return {"4",  0x434347U, 0xD9D762U};
  if (shindo < 5.0) return {"5-", 0x262626U, 0xE09D00U};
  if (shindo < 5.5) return {"5+", COLOR_Black, 0xE85D13U};
  if (shindo < 6.0) return {"6-", COLOR_White, 0xC21A00U};
  if (shindo < 6.5) return {"6+", COLOR_White, 0x800015U};
  return {"7", COLOR_White, 0xA500C2U};
}


//
//   インターフェース
//

// ADXL355のレジスタを読み込み
uint8_t readADXL(uint8_t reg) {
  Wire.beginTransmission(0x1D);
  Wire.write(reg);
  if (Wire.endTransmission(false)) return 0;//error
  if (Wire.requestFrom(0x1D, 1) != 1) return 0;//error
  return Wire.read();
}

// ADXL355のレジスタに書き込み
void writeADXL(uint8_t reg, uint8_t val) {
  Wire.beginTransmission(0x1D);
  Wire.write(reg);
  Wire.write(val);
  Wire.endTransmission(true);
}

// ADXL355のレジスタから連続バイト列を読み込み
bool readADXLBurst(uint8_t reg, byte *buf, int len) {
  Wire.beginTransmission(0x1D);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(0x1D, len) != len) return false;
  Wire.readBytes(buf, len);
  return true;
}

//センサー読み出しタスク（ODR1000Hz FIFOで複数サンプル一括読出し,FIR LPF,100Hz間引き）
void sensorTask(void *pvParameters) {
  const TickType_t xFrequency = pdMS_TO_TICKS(10);//10msのtick数を計算
  TickType_t xLastWakeTime = xTaskGetTickCount();  // 実行時刻保持
  static float z_dc = -99999.0f;//スリープ解除判定用のUD軸DC成分

  constexpr float factor = 980.665f / 128000.0f;
  //係数は：重力加速度[gal] / 感度[LSB/g]
  //±2g: 980.665f / 256000.0f
  //±4g: 980.665f / 128000.0f
  //±8g: 980.665f / 64000.0f

  constexpr int MAX_BURST_SETS = 24; // 24 * 9 = 216B (< 256B I2C buffer)
  byte fifo_buf[MAX_BURST_SETS * 9];

  while (true) {
    uint8_t entries = readADXL(0x05) & 0x7F; // FIFO_ENTRIES (軸単位、最大96)
    int remaining_sets = entries / 3;
    int valid_sets = 0;

    while (remaining_sets > 0) {
      int chunk_sets = (remaining_sets > MAX_BURST_SETS) ? MAX_BURST_SETS : remaining_sets;
      int bytes_to_read = chunk_sets * 9;

      if (!readADXLBurst(0x11, fifo_buf, bytes_to_read)) break;

      int byte_offset = 0;
      bool reach_empty = false;
      while (byte_offset + 9 <= bytes_to_read) {
        const byte *sample_ptr = &fifo_buf[byte_offset];
        bool isEmpty = (sample_ptr[2] & 0x02) || (sample_ptr[5] & 0x02) || (sample_ptr[8] & 0x02);
        if (isEmpty) {
          reach_empty = true;
          break; // FIFOが空になったら終了
        }

        bool isX = (sample_ptr[2] & 0x01) != 0; // Bit 0: X軸マーカー
        if (!isX) {
          byte_offset += 3; // 先頭がX軸でなければ1軸(3B)ずつ進めて再同期
          continue;
        }
        byte_offset += 9;

        int32_t xRaw0 = ((int32_t)sample_ptr[0] << 12) | ((int32_t)sample_ptr[1] << 4) | ((int32_t)sample_ptr[2] >> 4);
        int32_t yRaw0 = ((int32_t)sample_ptr[3] << 12) | ((int32_t)sample_ptr[4] << 4) | ((int32_t)sample_ptr[5] >> 4);
        int32_t zRaw0 = ((int32_t)sample_ptr[6] << 12) | ((int32_t)sample_ptr[7] << 4) | ((int32_t)sample_ptr[8] >> 4);

        xRaw0 = (xRaw0 << 12) >> 12;
        yRaw0 = (yRaw0 << 12) >> 12;
        zRaw0 = (zRaw0 << 12) >> 12;

        float x_gal = xRaw0 * -factor;//反転取り付けのためマイナス
        float y_gal = yRaw0 * +factor;
        float z_gal = zRaw0 * -factor;//反転取り付けのためマイナス

        if (!ring_1k_initialized) {
          //初回はリングウィンドウを今回値で埋めて、不連続によるリンギングを防止
          for (int i = 0; i < RING_1K_SIZE; i++) {
            ring_1k_x[i] = x_gal;
            ring_1k_y[i] = y_gal;
            ring_1k_z[i] = z_gal;
          }
          ring_1k_head = 0;
          ring_1k_initialized = true;
        } else {
          //初回以外は普通に貯める
          ring_1k_head = (ring_1k_head + 1) & RING_1K_MASK;
          ring_1k_x[ring_1k_head] = x_gal;
          ring_1k_y[ring_1k_head] = y_gal;
          ring_1k_z[ring_1k_head] = z_gal;
        }
        valid_sets++;
      }

      // FIFO側も軸ずれを空読みして先頭をX軸に揃える（FIFOが空でなければ）
      int align_skip_bytes = byte_offset % 9;
      if (!reach_empty && align_skip_bytes > 0) {
        byte discard_buf[6];
        readADXLBurst(0x11, discard_buf, align_skip_bytes);
      }

      remaining_sets -= chunk_sets;
    }

    if (valid_sets > 0) {
      //FIR畳み込み
      float fx = 0.0f, fy = 0.0f, fz = 0.0f;
      for (int k = 0; k < FIR_TAPS; k++) {
        int idx = (ring_1k_head - k) & RING_1K_MASK;
        float c = fir_coeff[k];
        fx += c * ring_1k_x[idx];
        fy += c * ring_1k_y[idx];
        fz += c * ring_1k_z[idx];
      }

      //100HZにダウンサンプルされた値を加速度値として採用
      constexpr int64_t FIR_GROUP_DELAY_US = 70000LL; // 141タップFIR @1000Hz の群遅延 70ms
      int next_index = (current_index + 1) % buffer_num;//インクリメント＆buffer_numで折り返す
      x_hist0[next_index] = fx;
      y_hist0[next_index] = fy;
      z_hist0[next_index] = fz;
      ts_hist0_us[next_index] = getSystemTimeUs() - FIR_GROUP_DELAY_US;

      portENTER_CRITICAL(&indexMux);
      current_index = next_index;
      portEXIT_CRITICAL(&indexMux);

      //揺れ検知によるスリープ解除
      if(z_dc == -99999.0f) z_dc = fz;//初回はDC成分を初期化
      z_dc = z_dc * 0.98f + fz * 0.02f;//DC成分の更新

      if (fabsf(fz - z_dc) > 10.0f) {
        portENTER_CRITICAL(&sleepMux);
        lastInteractionTime = millis();
        sleeping = false;
        portEXIT_CRITICAL(&sleepMux);
      }
    } else {
      // 通信エラー等で有効サンプルが取れない場合は0埋め（サンプリング周波数を維持）
      constexpr int64_t FIR_GROUP_DELAY_US = 70000LL;
      int next_index = (current_index + 1) % buffer_num;
      x_hist0[next_index] = 0.0f;
      y_hist0[next_index] = 0.0f;
      z_hist0[next_index] = 0.0f;
      ts_hist0_us[next_index] = getSystemTimeUs() - FIR_GROUP_DELAY_US;

      portENTER_CRITICAL(&indexMux);
      current_index = next_index;
      portEXIT_CRITICAL(&indexMux);
    }

    //100hz実行のためのdelay
    vTaskDelayUntil(&xLastWakeTime, xFrequency);
  }
}

void setSystemTimeSec(time_t sec) {
  portENTER_CRITICAL(&timeMux);
  sys_time_offset_us = (int64_t)sec * 1000000LL - esp_timer_get_time();
  portEXIT_CRITICAL(&timeMux);
}

void setSystemTimeUs(int64_t target_epoch_us, int64_t captured_raw_us) {
  portENTER_CRITICAL(&timeMux);
  sys_time_offset_us = target_epoch_us - captured_raw_us;
  portEXIT_CRITICAL(&timeMux);
}

void processGpsFix(int64_t start_raw_us) {
  static int64_t offs[GPS_SYNC_MEDIAN_N];
  static int cnt = 0;

  portENTER_CRITICAL(&gpsMux);
  gps_state = {
    gps_state.timeSynced, true, start_raw_us, gps_state.lastSyncRawUs, gps_state.lastRxRawUs,
    (int32_t)llround(gps.location.lat() * 1e7),
    (int32_t)llround(gps.location.lng() * 1e7),
    gps.altitude.isValid()   ? (int32_t)llround(gps.altitude.meters() * 1000.0) : 0,
    gps.satellites.isValid() ? (uint8_t)min<uint32_t>(gps.satellites.value(), 255) : 0,
    gps.hdop.isValid()       ? (uint16_t)constrain((int)lround(gps.hdop.hdop() * 100.0), 0, 65535) : 0
  };
  bool need_sync = !gps_state.timeSynced || (start_raw_us - gps_state.lastSyncRawUs >= GPS_RESYNC_INTERVAL_US);
  portEXIT_CRITICAL(&gpsMux);

  if (!need_sync || !gps.date.isValid() || !gps.time.isValid() || gps.date.year() < 2020) return;

  struct tm t = { gps.time.second(), gps.time.minute(), gps.time.hour(),
                  gps.date.day(), gps.date.month() - 1, gps.date.year() - 1900 };
  time_t utc_sec = mktime(&t);
  if (utc_sec == (time_t)-1) return;

  offs[cnt++] = (int64_t)(utc_sec + 9 * 3600) * 1000000LL
              + (int64_t)gps.time.centisecond() * 10000LL + GPS_NMEA_DELAY_US - start_raw_us;
  if (cnt < GPS_SYNC_MEDIAN_N) return;

  std::nth_element(offs, offs + GPS_SYNC_MEDIAN_N / 2, offs + GPS_SYNC_MEDIAN_N);
  int64_t synced_us = start_raw_us + offs[GPS_SYNC_MEDIAN_N / 2];
  setSystemTimeUs(synced_us, start_raw_us);
  cnt = 0;

  time_t sec = (time_t)(synced_us / 1000000LL);
  struct tm rt;
  localtime_r(&sec, &rt);
  if (i2cMutex && xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(20)) == pdTRUE) {
    M5.Rtc.setDateTime({ { rt.tm_year + 1900, rt.tm_mon + 1, rt.tm_mday, rt.tm_wday },
                         { rt.tm_hour, rt.tm_min, rt.tm_sec } });
    xSemaphoreGive(i2cMutex);
  }
  portENTER_CRITICAL(&gpsMux);
  gps_state.timeSynced = true;
  gps_state.lastSyncRawUs = start_raw_us;
  portEXIT_CRITICAL(&gpsMux);
}

void pollGps() {
  static int64_t line_us = 0, rmc_us = 0;
  static char pfx[6];
  static uint8_t pfx_len = 0;
  bool got_byte = false;
  while (gpsSerial.available() > 0) {
    int ch = gpsSerial.read();
    got_byte = true;
    if (ch == '$') { line_us = esp_timer_get_time(); pfx_len = 0; }
    if (pfx_len < 6 && (pfx[pfx_len++] = (char)ch, pfx_len == 6) && !strncmp(pfx + 3, "RMC", 3)) rmc_us = line_us;
    if (gps.encode((char)ch) && gps.date.isUpdated() && gps.location.isValid()) processGpsFix(rmc_us);
  }
  if (got_byte) {
    portENTER_CRITICAL(&gpsMux);
    gps_state.lastRxRawUs = esp_timer_get_time();
    portEXIT_CRITICAL(&gpsMux);
  }
}

void initSystemTimeFromRTC() {
  auto r = M5.Rtc.getDateTime();
  struct tm t = { r.time.seconds, r.time.minutes, r.time.hours,
                  r.date.date, r.date.month - 1, r.date.year - 1900 };
  time_t sec = mktime(&t);
  if (sec != (time_t)-1) setSystemTimeSec(sec);
}

int64_t getSystemTimeUs() {
  portENTER_CRITICAL(&timeMux);
  int64_t now_us = max<int64_t>(0, esp_timer_get_time() + sys_time_offset_us);
  portEXIT_CRITICAL(&timeMux);
  return now_us;
}

m5::rtc_datetime_t getSystemDateTime() {
  time_t sec = (time_t)(getSystemTimeUs() / 1000000LL);
  struct tm t;
  localtime_r(&sec, &t);
  return { { (int16_t)(t.tm_year + 1900), (int8_t)(t.tm_mon + 1), (int8_t)t.tm_mday, (int8_t)t.tm_wday },
           { (int8_t)t.tm_hour, (int8_t)t.tm_min, (int8_t)t.tm_sec } };
}

//RTCへの時刻の設定（曜日算出、Validation）
void setRTC(int year, int month, int day, int hour, int minute, int second) {
  //validationする
  if (year >= 2020 && year <= 2099 && month >= 1 && month <= 12 && day >= 1 && day <= 31 &&
    hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59) {
  
    if (i2cMutex != NULL && xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(20)) == pdTRUE) {
      //曜日を取得（t.tm_wdayが曜日インデックスになる）
      struct tm t = { second, minute, hour, day, month - 1, year - 1900 };
      time_t sec = mktime(&t);

      //RTCに設定
      M5.Rtc.setDateTime({ { year, month, day, t.tm_wday }, { hour, minute, second } });
      if (sec != (time_t)-1) {
        setSystemTimeSec(sec);
        portENTER_CRITICAL(&gpsMux);
        gps_state.timeSynced = false;
        gps_state.lastSyncRawUs = 0;
        portEXIT_CRITICAL(&gpsMux);
      }
        
      xSemaphoreGive(i2cMutex);
    }
  }
}

//
//   システム
//

//タッチ監視タスク
void TouchTask(void *pvParameters){
  lastInteractionTime = millis();
  while (true) {
    vTaskDelay(pdMS_TO_TICKS(sleeping ? 200 : 20));
    if (i2cMutex == NULL || xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(20)) != pdTRUE) {
      continue;
    }
    M5.update();
    xSemaphoreGive(i2cMutex);
    auto t = M5.Touch.getDetail();
    static bool Ignore_touch = false;

    ScreenMode prev_mode = screen_mode;
    LGFX_Button* allBtns[] = { &qrBtn, &menuBtn, &backBtn, &wifiBtn, &briBtn, &sleepBtn, &ledBtn };
    if (sleeping || Ignore_touch) {
      for (auto* b : allBtns) {
        b->press(false);
      }
      if (sleeping) screen_mode = SCREEN_SUMMARY;
    
    } else if (screen_mode == SCREEN_SUMMARY) {
      qrBtn.press(t.isPressed() && qrBtn.contains(t.x, t.y));
      menuBtn.press(t.isPressed() && menuBtn.contains(t.x, t.y));
      
      if (qrBtn.justPressed())        screen_mode = SCREEN_QR;
      else if (menuBtn.justPressed()) screen_mode = SCREEN_MENU;
      
      if (t.wasPressed() && t.x >= 10 && t.x < 310 && t.y >= 35 && t.y < 115) {
        //波形エリアタップ
        switch_axis();
      }
    
    } else if (screen_mode == SCREEN_QR) {
      if (t.wasPressed()) screen_mode = SCREEN_SUMMARY;
    
    } else if (screen_mode == SCREEN_MENU) {
      LGFX_Button* menuBtns[] = { &backBtn, &wifiBtn, &briBtn, &sleepBtn, &ledBtn };
      for (auto* b : menuBtns) b->press(t.isPressed() && b->contains(t.x, t.y));

      if (backBtn.justPressed())       screen_mode = SCREEN_SUMMARY;
      else if (wifiBtn.justPressed())  wifi_enabled  = !wifi_enabled;
      else if (sleepBtn.justPressed()) sleep_enabled = !sleep_enabled;
      else if (ledBtn.justPressed())   led_enabled   = !led_enabled;
      else if (briBtn.justPressed()) {
        if (current_brightness < 100)      current_brightness = 140;
        else if (current_brightness < 200) current_brightness = 255;
        else                               current_brightness = 40;
      }
    }

    if (screen_mode != prev_mode) {
      for (auto* b : allBtns) b->press(false);
      Ignore_touch = true;
    }

    if (M5.Touch.getCount() > 0) {
      portENTER_CRITICAL(&sleepMux);
      if (sleeping) Ignore_touch = true;
      sleeping = false;
      lastInteractionTime = millis();
      portEXIT_CRITICAL(&sleepMux);
    } else {
      Ignore_touch = false;
    }

    portENTER_CRITICAL(&sleepMux);
    if (!sleeping && sleep_enabled && (long)(millis() - lastInteractionTime) > SLEEP_TIMEOUT_MS) {
      sleeping = true;
    }
    portEXIT_CRITICAL(&sleepMux);
  }
}

//エラー表示して処理終了
void die(const char* msg) {
  M5.Display.fillScreen(COLOR_Black);
  M5.Display.setTextColor(0xFF0000U, COLOR_Black);
  M5.Display.drawCentreString(msg, 160, 110, &fonts::lgfxJapanGothicP_16);
  while (true) delay(1000);
}

//スリープ切り替え
uint8_t sleep(bool sleeping) {
  uint8_t new_brightness = 0;
  if (sleeping) {
    new_brightness = 0;
    M5.Display.sleep();
    M5.Display.setBrightness(new_brightness);
    setCpuFrequencyMhz(80);
  } else {
    setCpuFrequencyMhz(240);
    new_brightness = current_brightness;
    M5.Display.wakeup();
    M5.Display.setBrightness(new_brightness);
  }

  return new_brightness;
}