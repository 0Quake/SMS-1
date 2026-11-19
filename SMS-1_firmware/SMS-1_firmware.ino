#include <M5Unified.h>
#include <utility/led/LED_Strip_Class.hpp>
#include "esp_dsp.h"
#include "esp_heap_caps.h"
#include <SPI.h>
#include <SD.h>
#include <Wire.h>
#pragma GCC optimize ("O3")
#include <WiFi.h>
#include <ESPmDNS.h>
#include <AsyncTCP.h>
#include <ESPAsyncWebServer.h>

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


const int sample_num = 6000;
const int FFT_num = 8192;
const float SAMPLING_FREQUENCY = 100;
alignas(16) float fft_buf[FFT_num * 2];
alignas(16) float fft_w[FFT_num];

float *Filter_const;//FFTした後の値にかけるフィルタ値用の変数(震度計算に特有のフィルタ値)
float *result;//ベクトル合成後の加速度を格納する変数

volatile int current_index = -1;
volatile uint32_t write_seq = 0;
SemaphoreHandle_t i2cMutex = NULL;
portMUX_TYPE indexMux = portMUX_INITIALIZER_UNLOCKED;
float *x_hist0;
float *y_hist0;
const float invFFT = 1.0f / FFT_num;
float *z_hist0;

float *x_highpass;
float *y_highpass;
float *z_highpass;

int last_index0 = -1;

int BatteryLevel = 0;

bool builtin_calc = true;
volatile uint8_t current_brightness = 255;

struct AccData {
    float x;
    float y;
    float z;
};

#define MAX_SEND_SAMPLES 200
struct WSPacket {
    uint8_t sensorId;    // 0 or 1
    uint8_t dt[7]; //西暦上2桁、下2桁、月～秒
    uint8_t sequence; //循環する通し番号
    uint8_t pad[3]; //余白
    AccData data[MAX_SEND_SAMPLES];
};
WSPacket Packet_Sensor0;

struct ShindoStruct {
  const char* grade;
  uint16_t color;
  uint16_t background;
};

TaskHandle_t sensorTaskHandle;
void sensorTask(void *pvParameters) {
  const TickType_t xFrequency = pdMS_TO_TICKS(10);//10msのtick数を計算
  TickType_t xLastWakeTime = xTaskGetTickCount();  // 実行時刻保持


    byte bs5_0[9];
  while (true) {
    bool i2cSuccess = false;
    Wire.beginTransmission(0x1D); // デバイスアドレスを指定して通信開始
    Wire.write(0x08);             // 読み取りレジスタアドレス指定して書き込み

    // データ受信（読み取り）
    if (Wire.endTransmission(true) == 0 ) {// 書き込み完了、ステータス検証
      if (Wire.requestFrom(0x1D, 9) == 9) { // 受信データリクエスト（I2Cアドレスと受信バイト数指定）、バイト数検証
        for (int i=0; i < 9; i++){
          bs5_0[i] = Wire.read();
        }
        i2cSuccess = true;
      }
    }

    if (i2cSuccess) {
      int32_t xRaw0 = ((int32_t)bs5_0[0] << 12) | ((int32_t)bs5_0[1] << 4) | ((int32_t)bs5_0[2] >> 4);
      int32_t yRaw0 = ((int32_t)bs5_0[3] << 12) | ((int32_t)bs5_0[4] << 4) | ((int32_t)bs5_0[5] >> 4);
      int32_t zRaw0 = ((int32_t)bs5_0[6] << 12) | ((int32_t)bs5_0[7] << 4) | ((int32_t)bs5_0[8] >> 4);

      xRaw0 = (xRaw0 << 12) >> 12;
      yRaw0 = (yRaw0 << 12) >> 12;
      zRaw0 = (zRaw0 << 12) >> 12;

      int next_index;
      portENTER_CRITICAL(&indexMux);
      if(current_index >= sample_num - 1){
        next_index = 0;  
      }else{
        next_index = current_index + 1;  
      }
      write_seq++; // 奇数にする（書き込み中フラグ）
      portEXIT_CRITICAL(&indexMux);

      //-0.003831f = 256.0 * 0.1 * 9.80665

      //係数は：重力加速度[gal] / 感度[LSB/g]
      //±2g: 980.665f / 256000.0f = 0.00383072265f
      //±4g: 980.665f / 128000.0f = 0.00766144531f
      //±8g: 980.665f / 64000.0f =0.01532289062f

      x_hist0[next_index] = xRaw0 * -0.007661f;//反転取り付けのためマイナス
      y_hist0[next_index] = yRaw0 * 0.007661f;
      z_hist0[next_index] = zRaw0 * -0.007661f;//反転取り付けのためマイナス

      portENTER_CRITICAL(&indexMux);
      current_index = next_index;
      write_seq++; // 偶数にする（書き込み完了フラグ）
      portEXIT_CRITICAL(&indexMux);
    }

    //100hz実行のためのdelay
    vTaskDelayUntil(&xLastWakeTime, xFrequency);
  }
}

TaskHandle_t wsTaskHandle;
uint8_t sequence_Sensor0 = 0;
void wsTask(void *pvParameters){
  const TickType_t xDelay = pdMS_TO_TICKS(600);

  while (true) {//600msごとに
    vTaskDelay(xDelay);

    int local_current_index;
    portENTER_CRITICAL(&indexMux);
    local_current_index = current_index;
    portEXIT_CRITICAL(&indexMux);

    send_ws_packet(0, x_hist0, y_hist0, z_hist0, last_index0, &Packet_Sensor0, sequence_Sensor0, local_current_index); 
  }
}

TaskHandle_t touchTaskHandle;
LGFX_Button qrBtn;
volatile unsigned long lastTouchTime = 0;
volatile bool sleeping = false;
volatile bool showing_qr = false;
void TouchTask(void *pvParameters){
  lastTouchTime = millis();
  while (true) {
    vTaskDelay(pdMS_TO_TICKS(sleeping ? 150 : 40));
    if (i2cMutex != NULL && xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(20)) == pdTRUE) {
      M5.update();
      xSemaphoreGive(i2cMutex);
    }
    auto t = M5.Touch.getDetail();
    
    if (!sleeping) {
      qrBtn.press(t.isPressed() && qrBtn.contains(t.x, t.y));
      if (showing_qr && t.wasPressed()) showing_qr = false; // 表示中にタップで閉じる
      else if (qrBtn.justPressed())     showing_qr = true;  // 通常時にボタンで開く
    } else {
      qrBtn.press(false);
      showing_qr = false;
    }

    if (M5.Touch.getCount() > 0) {
      sleeping = false;
      lastTouchTime = millis();
    }

    if (!sleeping && millis() - lastTouchTime > 60000) {
      sleeping = true;
    }
  }
}

void setup() {
  Serial.begin(115200);

  auto cfg = M5.config();
  cfg.internal_imu = false; // 内臓IMUを初期化しない
  cfg.internal_spk = false; // スピーカーを初期化しない
  M5.begin(cfg);
  M5.Power.begin();

  // M5GO Bottom2 RGB LED (GPIO 5, 10個)
  auto busled = std::make_shared<m5::LedBus_RMT>();
  auto buscfg = busled->getConfig();
  buscfg.pin_data = 5;
  busled->setConfig(buscfg);
  auto led_strip = std::make_shared<m5::LED_Strip_Class>();
  auto ledcfg = led_strip->getConfig();
  ledcfg.led_count = 10;
  ledcfg.byte_per_led = 3;
  led_strip->setBus(busled);
  led_strip->setConfig(ledcfg);
  M5.Led.setLedInstance(led_strip);
  M5.Led.begin();
  M5.Led.setBrightness(40);
  M5.Led.setAllColor((uint16_t)0);

  M5.Display.setBrightness(current_brightness);
  M5.Display.fillScreen(0x31a7);
  M5.Display.setTextColor(WHITE, 0x31a7);
  M5.Display.setTextSize(1);     
  M5.Display.setTextDatum(4);
  M5.Display.setTextSize(0.5f);
  M5.Display.drawCentreString("SMS-1 Seismometer", 160, 100, &fonts::FreeSansBold24pt7b); // (文字列, x座標, y座標, フォント番号)
  M5.Display.setTextSize(1.0f);
  M5.Display.drawCentreString("Booting...", 160, 138, &fonts::lgfxJapanGothicP_12); // (文字列, x座標, y座標, フォント番号)
  M5.Display.setTextDatum(0);

    // メモリ描画領域の初期設定（スプライト）
  if (!canvas.createSprite(M5.Display.width(), M5.Display.height())) {
    die("Error: Display Alloc Failed");
  }

  //↓メモリ確保
  x_hist0 = (float*) ps_calloc( sample_num, sizeof(float) );
  y_hist0 = (float*) ps_calloc( sample_num, sizeof(float) );
  z_hist0 = (float*) ps_calloc( sample_num, sizeof(float) );

  x_highpass = (float*) ps_calloc( sample_num, sizeof(float) );
  y_highpass = (float*) ps_calloc( sample_num, sizeof(float) );
  z_highpass = (float*) ps_calloc( sample_num, sizeof(float) );
  
  if (dsps_gen_w_r2_fc32(fft_w, FFT_num) != ESP_OK) {
    die("Error: FFT Init Failed");
  }

  result = (float*) ps_calloc( FFT_num, sizeof(float) );
  Filter_const = (float*) ps_calloc( FFT_num, sizeof(float) );
  if (!x_hist0 || !y_hist0 || !z_hist0 ||
      !x_highpass || !y_highpass || !z_highpass ||
      !result || !Filter_const) {
    die("Error: Memory Alloc Failed");
  }
  //↑メモリ確保

  pinMode(1, INPUT_PULLUP);
  pinMode(2, INPUT_PULLUP);

  i2cMutex = xSemaphoreCreateMutex();
  if (!i2cMutex) {
    die("Error: Mutex Init Failed");
  }

  Wire.begin(2, 1); // I2C通信端子指定(SDA, SCL)
  Wire.setTimeOut(50); // タイムアウト 50ms
  //Wire.setClock(400000); // Wireバスを400kHz(はやい)に

  writeADXL(0x2F, 0x52); // リセット（スタンバイ）
  delay(2);              //リセット待ち

  Wire.beginTransmission(0x1D);
  Wire.write(0x00);
  uint8_t err = Wire.endTransmission(false);
  uint8_t devId = 0;
  if (err == 0 && Wire.requestFrom(0x1D, 1) == 1) {
    devId = Wire.read();
  }
  if (devId != 0xAD) {
    die("Error: Sensor Unavailable");
  }

  writeADXL(0x28, 0x05); // ODR 125Hz / LPF 31.25Hz
  writeADXL(0x2C, 0x02); // ±4g レンジ
  writeADXL(0x2D, 0x00); // 測定開始

  SPI.begin(SD_SPI_SCK_PIN, SD_SPI_MISO_PIN, SD_SPI_MOSI_PIN, SD_SPI_CS_PIN);
  SD.begin(SD_SPI_CS_PIN, SPI, 25000000);

  calc_Filter_const();
	xTaskCreatePinnedToCore(//センサータスク
    sensorTask,
    "SensorTask",
    4096,
    NULL,
    5,//高優先度
    &sensorTaskHandle,
    1//コア1（loop()とセンサータスクのみ割り当てでジッター抑制）
  );

  // アクセスポイント設定
  WiFi.mode(WIFI_AP);
  WiFi.softAP(WIFI_SSID, WIFI_PWD);
  WiFi.softAPConfig(ip, ip, subnet); // IPアドレス、ゲートウェイ、サブネットマスクの設定

  int dns_retry = 0;
  while (!MDNS.begin(MDNS_NAME) && dns_retry < 10) {
    delay(100);
    dns_retry++;
  }

  server.on("/", HTTP_GET, [](AsyncWebServerRequest *request) {
    if (!SD.exists("/index.html.gz")) {
      request->send(404, "text/plain", "404");
      return;
    }
    AsyncWebServerResponse *response = request->beginResponse(SD, "/index.html.gz", "text/html");
    if (!response) {
      request->send(500, "text/plain", "500");
      return;
    }
    response->addHeader("Content-Encoding", "gzip");
    request->send(response);
  });
  server.on("/download.html", HTTP_GET, [](AsyncWebServerRequest *request) {
    if (!SD.exists("/download.html.gz")) {
      request->send(404, "text/plain", "404");
      return;
    }
    AsyncWebServerResponse *response = request->beginResponse(SD, "/download.html.gz", "text/html");
    if (!response) {
      request->send(500, "text/plain", "500");
      return;
    }
    response->addHeader("Content-Encoding", "gzip");
    request->send(response);
  });
  wsHandler.onMessage([](AsyncWebSocket *server, AsyncWebSocketClient *client, const uint8_t *data, size_t len) {
    if (len == 0 || len >= 32) return; // 不正データをはじく
    char msg[32];
    memcpy(msg, data, len);
    msg[len] = '\0';//データ終わりをマーク
    if (strcmp(msg, "disable_BCalc") == 0) {
      builtin_calc = false;
      ws.textAll("BCalc_D");
    } else if(strcmp(msg, "enable_BCalc") == 0) {
      builtin_calc = true;
      ws.textAll("BCalc_E");
    } else if(strncmp(msg, "bri_", 4) == 0 && isdigit((unsigned char)msg[4])) {
      current_brightness = constrain(atoi(msg + 4), 0, 255);
    } else if(strncmp(msg, "CALIBTIME",9) == 0 && len == 23){
      int year, month, day, hour, minute, second;

      //頭9文字無視、各変数に代入
      if (sscanf(msg + 9, "%4d%2d%2d%2d%2d%2d", &year, &month, &day, &hour, &minute, &second) == 6 &&
          year >= 2020 && year <= 2099 && month >= 1 && month <= 12 && day >= 1 && day <= 31 &&
          hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59) {
        if (i2cMutex != NULL && xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(20)) == pdTRUE) {
          // RTCに設定
          M5.Rtc.setDateTime({ { year, month, day, 0 }, { hour, minute, second } });

          xSemaphoreGive(i2cMutex);
        }
      }
    } 
  });
  wsHandler.onConnect([](AsyncWebSocket *server, AsyncWebSocketClient *client) {
    constexpr size_t MAX_WS_CLIENTS = 5;
    if (server->count() > MAX_WS_CLIENTS) {
      client->close(1008, "Too many clients");
      return;
    }

    if(builtin_calc) client->text("BCalc_E");
    else client->text("BCalc_D");

    client->text("Bri_"+String(current_brightness));
  });

  server.addHandler(&ws);
  server.begin();

  canvas.fillScreen(0x31a7);

  canvas.fillRect(0, 0, 320, 24, 0x2104);
  canvas.setTextSize(1);              // テキストサイズ倍率(整数で指定)
  canvas.setTextColor(WHITE, 0x2104);
  canvas.drawString("SMS-1 Seismometer", 6, 4, &fonts::lgfxJapanGothicP_16);

  qrBtn.initButtonUL(&canvas, 218, 172, 45, 45, 0x62626cU, 0x363639U, 0xccccccU, "QR");
  qrBtn.setDrawCb([](LovyanGFX *gfx, int32_t x, int32_t y, int32_t w, int32_t h, bool invert, const char* long_name) {
    uint32_t fill = invert ? 0x62626cU : 0x363639U;
    gfx->fillRoundRect(x, y, w, h, 7, fill);
    gfx->drawRoundRect(x, y, w, h, 7, 0x62626cU);
    gfx->setTextColor(0xccccccU, fill);
    gfx->setTextDatum(MC_DATUM);
    gfx->drawString(long_name ? long_name : "QR", x + w / 2, y + h / 2);
    gfx->setTextDatum(0);
  });

  xTaskCreatePinnedToCore(
    wsTask,
    "WSTask",
    4096,
    NULL,
    1,//中優先度
    &wsTaskHandle,
    0                 // 実行するコア（0 = PRO_CPU）
  );
  xTaskCreatePinnedToCore(
    TouchTask,
    "TouchTask",
    8192,
    NULL,
    2,//低優先度
    &touchTaskHandle,
    0                 // 実行するコア（0 = PRO_CPU）
  );
}

void loop() {
  static bool applied_sleeping = false;
  static uint8_t applied_brightness = current_brightness;
  static bool applied_builtin_calc = true;

  bool target_sleeping = sleeping;
  uint8_t target_brightness = current_brightness;
  bool target_builtin_calc = builtin_calc;
  bool woke_up = false;
  
  if (target_sleeping != applied_sleeping) {
    if (i2cMutex != NULL && xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(20)) == pdTRUE) {
      if (target_sleeping) {
        M5.Display.setBrightness(0);
        M5.Display.sleep();
        applied_brightness = 0;
      } else {
        M5.Display.setBrightness(target_brightness);
        M5.Display.wakeup();
        applied_brightness = target_brightness;
        woke_up = true;
      }
      xSemaphoreGive(i2cMutex);
      applied_sleeping = target_sleeping;
    }
  } else if (!target_sleeping && target_brightness != applied_brightness) {
    if (i2cMutex != NULL && xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(20)) == pdTRUE) {
      M5.Display.setBrightness(target_brightness);
      xSemaphoreGive(i2cMutex);
      applied_brightness = target_brightness;
    }
  }

  int local_battery = 0;
  if (i2cMutex != NULL && xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(20)) == pdTRUE) {
    local_battery = M5.Power.getBatteryLevel();
    xSemaphoreGive(i2cMutex);
  }
  BatteryLevel = local_battery;

  uint16_t target_led_color = 0;

  if(target_builtin_calc && !target_sleeping){
    int local_current_index;
    uint32_t seq1, seq2;

    do {
      seq1 = write_seq;

      portENTER_CRITICAL(&indexMux);
      local_current_index = current_index;
      portEXIT_CRITICAL(&indexMux);

      //加速度配列を時刻歴に並び替え
      form_acc_array(x_hist0, x_highpass, sample_num, local_current_index);
      form_acc_array(y_hist0, y_highpass, sample_num, local_current_index);
      form_acc_array(z_hist0, z_highpass, sample_num, local_current_index);

      seq2 = write_seq;
    } while ((seq1 & 1) || (seq1 != seq2));

    //直流成分除去
    DCRemoval(x_highpass,6000);
    DCRemoval(y_highpass,6000);
    DCRemoval(z_highpass,6000);

    float PGA = 0;
    float PGA_z = 0;
    for (int i = sample_num - 1000; i < sample_num; i++) {
      float GA = x_highpass[i]*x_highpass[i] + y_highpass[i]*y_highpass[i] + z_highpass[i]*z_highpass[i];//ベクトル合成のsqrt()はあとでやる
      float GA_z = z_highpass[i]*z_highpass[i];
      if(PGA < GA) { PGA = GA; }
      if(PGA_z < GA_z) { PGA_z = GA_z; }
    }
    PGA = sqrt(PGA);
    PGA_z = sqrt(PGA_z);

    float shindo_n = calc_shindo(x_highpass,y_highpass,z_highpass);
    ShindoStruct shindo = get_shindo(shindo_n);
    if (shindo_n >= 2.5f) {
      target_led_color = shindo.background;
    }

    if(PGA > 10) {
      sleeping = false;
    }

    if(builtin_calc) {//上の計算中にフラグが変わった時のために再度分岐
      canvas.setTextFont(&fonts::lgfxJapanGothicP_16);
      canvas.fillRect(0, 25, 320, 215, 0x31a7);
      canvas.setTextColor(WHITE);           // テキスト色(文字色, 文字背景)
      canvas.setCursor(10, 130);              // テキスト表示座標(x座標, y座標)
      canvas.printf("PGA(10s): %.2fgal  接続: %zu台", PGA, ws.count());
  
      canvas.setTextColor(shindo.color); // テキスト色(文字色, 文字背景)
      canvas.fillRoundRect(10, 160, 158, 70, 7, shindo.background);  //Disp:240x320

      canvas.setCursor(24, 194);             // テキスト表示座標(x座標, y座標)
      canvas.print("震度");
      canvas.drawCentreString(shindo.grade, 89, 175, &fonts::FreeSansBold24pt7b); // (文字列, x座標, y座標, フォント番号)
      
      canvas.setTextFont(&fonts::lgfxJapanGothicP_16);
      canvas.setCursor(119, 195);              // テキスト表示座標(x座標, y座標)
      canvas.printf("(%.1f)", shindo_n);


      canvas.fillRoundRect(10, 35, 300, 80, 4, 0x18c3);  //Disp:240x320
      //35 75 115

      canvas.setColor(0x39E8);
      for (int i = 0; i <= 10; i++) {
        int x = 35 + i * (250 / 10);
        canvas.drawLine(x, 35+5, x, 115-5);
      }

      canvas.setColor(WHITE);
      int X0 = 0;
      int Y0 = 0;
      float scale = max(10.0f, powf(10.0f, ceilf(log10f(PGA_z))));
      for (int i = 0; i < 250; i++) {
        float *p = &z_highpass[sample_num - 1000 + i * 4];
        float peak = p[0];
        if (fabsf(p[1]) > fabsf(peak)) peak = p[1];
        if (fabsf(p[2]) > fabsf(peak)) peak = p[2];
        if (fabsf(p[3]) > fabsf(peak)) peak = p[3];
  
        int x = 35 + i;
        int y = int(peak / scale * 37) + 75;
        if(0 < i) canvas.drawLine(X0, Y0, x, y);
        X0 = x;
        Y0 = y;
      }


      canvas.setTextFont(&fonts::lgfxJapanGothicP_12);
      canvas.setTextColor(0xbdd7, 0x18c3); // テキスト色(文字色, 文字背景)
      canvas.setTextDatum(BL_DATUM);       // 左下基準
      canvas.drawString("-10s", 38, 112);
      canvas.setTextDatum(0);              // 基準を戻す

      canvas.setTextColor(0xbdd7); // テキスト色(文字色, 文字背景)
      canvas.setRotation(3);                // 90° 反時計回り（下→上）
      canvas.setTextDatum(MC_DATUM);        // 中央基準にすると位置合わせが楽

      canvas.drawString("UD", 240 - 75, 24);
      canvas.drawString("±" + String(scale, 0) + "gal", 240 - 75, 296);

      canvas.setRotation(0);
      canvas.setTextDatum(0);               // 基準を戻す

    }
    applied_builtin_calc = true;
  } else if (!target_builtin_calc && !target_sleeping) {
    if (applied_builtin_calc || woke_up) {
      canvas.fillRect(0, 25, 320, 135, 0x31a7);
      canvas.setTextFont(&fonts::lgfxJapanGothicP_16);
      canvas.setTextColor(WHITE, 0x31a7);
      canvas.setCursor(0, 40);
      canvas.fillRoundRect(10, 160, 158, 70, 7, 0x31a7);  //下部の震度階級をけす
      canvas.print("<内部演算 停止中>");
      applied_builtin_calc = false;
    }
  }

  static uint16_t applied_led_color = 0;
  if (target_led_color != applied_led_color) {
    M5.Led.setAllColor(target_led_color);
    applied_led_color = target_led_color;
  }

  if (!target_sleeping) {
    if (showing_qr) {
      canvas.fillRect(0, 25, 320, 215, 0x31a7);

      // 左：Wi-Fi QR（Version 4: 99x99）
      canvas.fillRect(22, 50, 120, 120, 0xffff);
      canvas.qrcode("WIFI:T:WPA;S:" + String(WIFI_SSID) + ";P:" + String(WIFI_PWD) + ";;", 32, 60, 99, 4);

      // 右：URL QR（Version 2: 100x100）
      canvas.fillRect(178, 50, 120, 120, 0xffff);
      canvas.qrcode("http://" + String(MDNS_NAME) + ".local", 188, 60, 100, 2);

      canvas.setTextDatum(MC_DATUM);

      // 真ん中の右矢印
      canvas.setTextFont(&fonts::lgfxJapanGothicP_16);
      canvas.setTextColor(0xbdd7, 0x31a7);
      canvas.drawString("→", 160, 110);

      // 下部ヒント（薄めの色）
      canvas.setTextFont(&fonts::lgfxJapanGothicP_12);
      canvas.setTextColor(0x9cf3, 0x31a7);
      canvas.drawString("画面タップで戻る", 160, 214);

      canvas.setTextDatum(0);
    } else {
      canvas.setTextFont(&fonts::lgfxJapanGothicP_16);
      qrBtn.drawButton();
    }
    canvas.setTextColor(WHITE, 0x2104);
    canvas.drawRightString("     Bat."+String(BatteryLevel)+"%", 314, 4, &fonts::lgfxJapanGothicP_16);
    canvas.pushSprite(&M5.Display, 0, 0);
  }

  // WebSocketのクリーンアップ処理を安全なスレッドコンテキストであるloop内で実行
  ws.cleanupClients();

  for (int i = 0; i < 12; i++) {
    if (sleeping != applied_sleeping) break;
    if (!sleeping && (current_brightness != applied_brightness || builtin_calc != applied_builtin_calc)) break;
    delay(50);
  }
}



/*
    Serial.println("c");

  auto dt = M5.Rtc.getDateTime();
  Serial.println("d");

  Serial.printf("RTC   UTC  :%04d/%02d/%02d  %02d:%02d:%02d\r\n"
               , dt.date.year
               , dt.date.month
               , dt.date.date
               , dt.time.hours
               , dt.time.minutes
               , dt.time.seconds
               );

  Serial.println("e");


  Serial.println(int(dt.date.year)*10000000000+int(dt.date.month)*100000000+int(dt.date.date)*1000000+int(dt.time.hours)*10000+int(dt.time.minutes)*100+int(dt.time.seconds));
  Serial.println("f");*/

void send_ws_packet(uint8_t sensorId, float* x, float* y, float* z, int& last_i, WSPacket* packet, uint8_t &sequence, int local_current_index) {
    packet->sensorId = sensorId;

    //クライアントが居ないときはマーカーだけ更新して終了
    if (ws.count() == 0) {
      last_i = local_current_index;
      return;
    }

    int count = 0;
    //前回送信位置から数え上げ、最新データまで
    while(last_i != local_current_index && count < MAX_SEND_SAMPLES){
      if(last_i == sample_num - 1) last_i = 0;
      else last_i += 1;
      packet->data[count] = { x[last_i], y[last_i], z[last_i] };
      count++;
    }

    if (count == 0) return;

    sequence++;

    //発報時刻を含める
    m5::rtc_datetime_t rt;
    memset(&rt, 0, sizeof(rt));
    if (i2cMutex != NULL && xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(20)) == pdTRUE) {
      rt = M5.Rtc.getDateTime(); 
      xSemaphoreGive(i2cMutex);
    }
    packet->dt[0] = (uint8_t)(rt.date.year / 100);//西暦上2桁
    packet->dt[1] = (uint8_t)(rt.date.year % 100);//西暦下2桁
    packet->dt[2] = rt.date.month;
    packet->dt[3] = rt.date.date;
    packet->dt[4] = rt.time.hours;
    packet->dt[5] = rt.time.minutes;
    packet->dt[6] = rt.time.seconds;

    packet->sequence = sequence;

    size_t packetSize = 12 + (count * sizeof(AccData));//送信バイト数計算
    ws.binaryAll((uint8_t*)packet, packetSize);
}

ShindoStruct get_shindo(float shindo) {
  if (shindo < 0.5) return {"0",  0xc618, 0x528a};
  if (shindo < 1.5) return {"1",  0x3a0b, 0x9d78};
  if (shindo < 2.5) return {"2",  0x0861, 0x5bd5};
  if (shindo < 3.5) return {"3",  0xc63c, 0x4250};
  if (shindo < 4.5) return {"4",  0x4a49, 0xdeac};
  if (shindo < 5.0) return {"5-", 0x2945, 0xe4e0};
  if (shindo < 5.5) return {"5+", 0x0000, 0xeae2};
  if (shindo < 6.0) return {"6-", 0xffff, 0xc0c0};
  if (shindo < 6.5) return {"6+", 0xffff, 0x8002};
  return {"7", 0xffff, 0xa018};
}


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








//加速度をフーリエ変換して、フィルタをかけて、逆変換する関数 (ESP-DSP SIMD版)
IRAM_ATTR void FFT_IFFT(float *dataR, float *dataI, float *out_sq) {
  // データ書き込み、虚部空ならゼロ埋め
  for (int i = 0; i < FFT_num; i++) {
    fft_buf[2 * i    ] = (i < sample_num && dataR != nullptr) ? dataR[i] : 0.0f;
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

float calc_shindo(float *data_X,float *data_Y,float *data_Z){
  memset(result, 0, sample_num * sizeof(float));
  FFT_IFFT(data_X, data_Y, result);
  FFT_IFFT(data_Z, nullptr, result);

  int target_index = int(SAMPLING_FREQUENCY * 0.3) - 1;//0.3秒目

  std::nth_element(result, result + target_index, result + sample_num, std::greater<float>());//降順ソートのかわり

  // ターゲット値の取り出しと平方根
  float target_val = sqrt(result[target_index]);//0.3秒目の1データにのみベクトル合成のsqrt()をやる
  float shindo = log10(target_val)*2.0f+0.94f;
  shindo = float(int(round(shindo * 100.0f) / 10.0f))/10.0f;


  return shindo;
}

/*void form_acc_array(float *arr, float *b, int length, int current_i){
    for (int i = current_i + 1; i < length; i++) {
        b[i - (current_i + 1)] = arr[i];
    }
    for (int i = 0; i <= current_i; i++) {
        b[i + length - (current_i + 1)] = arr[i];
    }
}*/

void form_acc_array(float *arr, float *b, int length, int current_i) {
    int len1 = length - (current_i + 1);
    int len2 = current_i + 1;
    
    memcpy(b, arr + current_i + 1, len1 * sizeof(float));    
    memcpy(b + len1, arr, len2 * sizeof(float));
}
// ADXL355のレジスタに書き込み
void writeADXL(uint8_t reg, uint8_t val) {
  Wire.beginTransmission(0x1D);
  Wire.write(reg);
  Wire.write(val);
  Wire.endTransmission(true);
}
//エラー表示して処理終了
void die(const char* msg) {
  M5.Display.fillScreen(BLACK);
  M5.Display.setTextColor(RED, BLACK);
  M5.Display.setTextDatum(4);
  M5.Display.drawCentreString(msg, 160, 110, &fonts::lgfxJapanGothicP_16);
  while (true) delay(1000);
}