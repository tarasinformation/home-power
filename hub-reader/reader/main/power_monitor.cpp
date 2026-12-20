#include "power_monitor.h"

#include <atomic>
#include <cstring>

#include <esp_log.h>
#include <esp_timer.h>
#include <esp_wifi.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <freertos/task.h>
#include <lwip/ip_addr.h>
#include <lwip/sockets.h>
#include <ping/ping_sock.h>

#include "secrets.h" // INDICATOR_IP, ECOFLOW_SN_PREFIX, ECOFLOW_SN_SUFFIX, MARSTEK_IP, MARSTEK_PORT (усі необов'язкові)

#ifndef INDICATOR_IP
#define INDICATOR_IP ""
#endif
// Лише для перевірки: адреса, яку пінгувати замість справжнього індикатора (змінна середовища
// HUB_READER_TEST_INDICATOR під час збірки). З неіснуючою адресою плата має оголосити «світла немає».
#ifdef INDICATOR_IP_TEST
#undef INDICATOR_IP
#define INDICATOR_IP INDICATOR_IP_TEST
#endif
#ifndef ECOFLOW_SN_PREFIX
#define ECOFLOW_SN_PREFIX ""
#endif
#ifndef ECOFLOW_SN_SUFFIX
#define ECOFLOW_SN_SUFFIX ""
#endif
#ifndef MARSTEK_IP
#define MARSTEK_IP ""
#endif
#ifndef MARSTEK_PORT
#define MARSTEK_PORT 30000
#endif

static const char *TAG = "power";

#define CYCLE_MS 20000     // період перевірки індикатора
#define PINGS_PER_CYCLE 3  // до трьох пакетів, таймаут кожного 1 с; відповів — далі не шлемо
#define FAILS_FOR_OFF 2    // стільки невдалих циклів поспіль = світла немає
#define BLE_EVERY_CYCLES 3 // станцію слухаємо раз на хвилину: заряд змінюється повільно
#define BLE_SCAN_MS 4000
// Якщо станцію EcoFlow не чути (переїхала в іншу кімнату), кожне прослуховування тягнеться повні
// BLE_SCAN_MS. Після стількох порожніх спроб поспіль слухаємо рідше; щойно почули — знову щохвилини.
#define BLE_MISSES_FOR_RARE 10
#define BLE_RARE_EVERY_CYCLES 15 // раз на 5 хв
// Станція Marstek: раз на хвилину. Станція відповідає не завжди (перевірено на Venus E 3.0: приблизно
// кожен п'ятий-десятий запит лишається без відповіді або повертає «Parse error»), тому за один раз
// до MS_ATTEMPTS спроб із паузою. Якщо вона мовчить кілька хвилин поспіль (вимкнена, API вимкнено,
// інша адреса), питаємо рідше, щоб не будити радіо й не турбувати станцію даремно.
#define MS_EVERY_CYCLES 3
#define MS_ATTEMPTS 3
#define MS_TIMEOUT_MS 2000 // відповідь зазвичай приходить за 0,1–0,5 с
#define MS_RETRY_GAP_MS 1000
#define MS_FAILS_FOR_RARE 5
#define MS_RARE_EVERY_CYCLES 30 // раз на 10 хв
// Режим станції Marstek (з версії 0.6.4, вимога власника 20.12.2026): станція має лишатися в режимі UPS,
// а після перезавантажень вона іноді опиняється в іншому. Раз на 10 хв плата читає режим (ES.GetMode) і,
// якщо він точно не UPS, надсилає ES.SetMode з режимом UPS — єдину команду в прошивці, яка змінює станцію.
// Якщо режим не вдалося прочитати або розібрати, плата нічого не надсилає. Якщо попередня команда не
// втрималась (режим знову не UPS), наступна спроба — лише за годину: щоб не сперечатися зі станцією чи
// з людиною, яка навмисно змінила режим у застосунку, щодесять хвилин.
// Вимкнути: #define MARSTEK_KEEP_UPS 0 у secrets.h.
#ifndef MARSTEK_KEEP_UPS
#define MARSTEK_KEEP_UPS 1
#endif
#define MODE_EVERY_CYCLES 30      // раз на 10 хв; перша перевірка за хвилину після запуску
// Станція відповідає не на кожен запит. Якщо режим прочитати не вдалося, перевірка лишається «винною»
// і повторюється щохвилини, доки не вдасться (0.6.4 чекала наступних 10 хв і пропустила три поспіль).
#define MODE_SKIP_AFTER_REPEAT 5  // стільки перевірок пропускаємо, якщо команда не втрималась

static std::atomic<bool> s_known{false};
static std::atomic<bool> s_power{true};
static std::atomic<int32_t> s_failed{0};
static std::atomic<uint32_t> s_first_fail_ms{0};
static std::atomic<uint32_t> s_cycles{0};
static std::atomic<bool> s_ble_ready{false};
static std::atomic<int32_t> s_soc{-1};
static std::atomic<uint32_t> s_soc_ms{0};
static std::atomic<int32_t> s_soc_rssi{0};
static std::atomic<int32_t> s_ble_misses{0};
static std::atomic<int32_t> s_msoc{-1};
static std::atomic<uint32_t> s_msoc_ms{0};
static std::atomic<int32_t> s_ms_fails{0};
static std::atomic<uint32_t> s_ms_retries{0};
static std::atomic<uint32_t> s_ms_empty{0};
static std::atomic<int32_t> s_mode{MODE_UNKNOWN};
static std::atomic<uint32_t> s_mode_ms{0};
static std::atomic<uint32_t> s_mode_fixes{0};
static std::atomic<uint32_t> s_mode_fix_fails{0};
static std::atomic<uint32_t> s_mode_tries{0};
static std::atomic<uint32_t> s_mode_misses{0};
static bool s_enabled = false;

static uint32_t now_ms()
{
    return (uint32_t)(esp_timer_get_time() / 1000);
}

// ---------- пінг індикатора ----------

static esp_ping_handle_t s_ping = nullptr;
static SemaphoreHandle_t s_ping_done = nullptr;
static volatile bool s_alive = false;

static void on_ping_success(esp_ping_handle_t handle, void *arg)
{
    s_alive = true;
    xSemaphoreGive(s_ping_done);
}

static void on_ping_end(esp_ping_handle_t handle, void *arg)
{
    xSemaphoreGive(s_ping_done);
}

static bool ping_setup()
{
    ip_addr_t target;
    if (!ipaddr_aton(INDICATOR_IP, &target)) {
        ESP_LOGE(TAG, "INDICATOR_IP у secrets.h некоректна");
        return false;
    }
    s_ping_done = xSemaphoreCreateBinary();
    esp_ping_config_t config = ESP_PING_DEFAULT_CONFIG();
    config.target_addr = target;
    config.count = PINGS_PER_CYCLE;
    config.interval_ms = 1000;
    config.timeout_ms = 1000;
    config.task_stack_size = 3072;
    esp_ping_callbacks_t callbacks = {};
    callbacks.on_ping_success = on_ping_success;
    callbacks.on_ping_end = on_ping_end;
    return s_ping_done && esp_ping_new_session(&config, &callbacks, &s_ping) == ESP_OK;
}

/** Один цикл: чи відповів індикатор хоча б на один із пакетів. */
static bool indicator_alive()
{
    s_alive = false;
    xSemaphoreTake(s_ping_done, 0); // прибрати сигнал, що лишився від попереднього циклу
    if (esp_ping_start(s_ping) != ESP_OK) {
        return false;
    }
    xSemaphoreTake(s_ping_done, pdMS_TO_TICKS((PINGS_PER_CYCLE + 2) * 1000));
    const bool alive = s_alive;
    if (alive) {
        esp_ping_stop(s_ping); // решту пакетів не шлемо
    }
    return alive;
}

static void measure()
{
    const uint32_t cycle_start = now_ms();
    if (indicator_alive()) {
        s_failed = 0;
        s_power = true;
        s_known = true;
    } else {
        if (s_failed == 0) {
            s_first_fail_ms = cycle_start;
        }
        s_failed++;
        if (s_failed >= FAILS_FOR_OFF) {
            s_power = false;
            s_known = true;
        }
    }
}

// ---------- заряд станції EcoFlow по Bluetooth ----------
// Станція (перевірено на DELTA 2 Max) розсилає заряд в оголошенні, без підключення й облікового запису.
// Дані виробника: код 0xB5B5, далі байт версії, 16 символів серійного номера і байт заряду у відсотках.
// Свою станцію впізнаємо за першими й останніми чотирма символами серійного номера.

#if CONFIG_BT_NIMBLE_ENABLED

#include <host/ble_hs.h>
#include <host/util/util.h>
#include <nimble/nimble_port.h>
#include <nimble/nimble_port_freertos.h>

static const bool EF_ENABLED = strlen(ECOFLOW_SN_PREFIX) == 4 && strlen(ECOFLOW_SN_SUFFIX) == 4;
static uint8_t s_own_addr_type;
static volatile bool s_heard = false;

static int on_gap_event(struct ble_gap_event *event, void *arg)
{
    if (event->type != BLE_GAP_EVENT_DISC) {
        return 0;
    }
    struct ble_hs_adv_fields fields;
    if (ble_hs_adv_parse_fields(&fields, event->disc.data, event->disc.length_data) != 0) {
        return 0;
    }
    const uint8_t *md = fields.mfg_data;
    // 2 байти коду виробника + версія + 16 символів номера + заряд
    if (md == nullptr || fields.mfg_data_len < 20 || md[0] != 0xB5 || md[1] != 0xB5) {
        return 0;
    }
    for (int i = 0; i < 4; i++) {
        if (md[3 + i] != (uint8_t)ECOFLOW_SN_PREFIX[i] || md[15 + i] != (uint8_t)ECOFLOW_SN_SUFFIX[i]) {
            return 0;
        }
    }
    if (md[19] > 100) {
        return 0;
    }
    s_soc = md[19];
    s_soc_ms = now_ms();
    s_soc_rssi = event->disc.rssi;
    s_heard = true;
    return 0;
}

static void on_ble_sync(void)
{
    if (ble_hs_util_ensure_addr(0) == 0 && ble_hs_id_infer_auto(0, &s_own_addr_type) == 0) {
        s_ble_ready = true;
    }
}

static void ble_host_task(void *arg)
{
    nimble_port_run();
    nimble_port_freertos_deinit();
}

static void ble_setup()
{
    if (!EF_ENABLED) {
        return; // станцію не задано: Bluetooth не запускаємо зовсім
    }
    if (nimble_port_init() != ESP_OK) {
        ESP_LOGE(TAG, "Bluetooth не запустився");
        return;
    }
    ble_hs_cfg.sync_cb = on_ble_sync;
    nimble_port_freertos_init(ble_host_task);
}

/** Слухає оголошення не довше BLE_SCAN_MS і зупиняється, щойно почуто свою станцію. */
static void listen_ecoflow()
{
    if (!s_ble_ready) {
        return;
    }
    struct ble_gap_disc_params params = {};
    params.passive = 1;           // лише слухаємо, нічого не запитуємо
    params.itvl = 160;            // 100 мс
    params.window = 80;           // 50 мс: половину часу радіо лишається для Wi-Fi
    params.filter_duplicates = 0; // чути повтори оголошень
    s_heard = false;
    if (ble_gap_disc(s_own_addr_type, BLE_SCAN_MS, &params, on_gap_event, nullptr) != 0) {
        ESP_LOGW(TAG, "сканування Bluetooth не запустилося");
        return;
    }
    const uint32_t started = now_ms();
    while (!s_heard && ble_gap_disc_active() && now_ms() - started < BLE_SCAN_MS + 500) {
        vTaskDelay(pdMS_TO_TICKS(25));
    }
    if (ble_gap_disc_active()) {
        ble_gap_disc_cancel();
    }
    if (s_heard) {
        s_ble_misses = 0;
    } else if (s_ble_misses < BLE_MISSES_FOR_RARE) {
        s_ble_misses++;
    }
}

#else // без Bluetooth у збірці

static void ble_setup() {}
static void listen_ecoflow() {}

#endif // CONFIG_BT_NIMBLE_ENABLED

// ---------- заряд станції Marstek у локальній мережі ----------
// Локальний API станції («Open API» у застосунку Marstek): JSON поверх UDP, типовий порт 30000.
// Опис: «Marstek Device Local API», Rev 3.1.2. Плата надсилає лише запит на читання ES.GetStatus
// і бере з відповіді bat_soc — заряд у відсотках. Єдина команда, що змінює станцію, — повернення
// в режим UPS (див. MARSTEK_KEEP_UPS вище).
// Перевірено на Venus E 3.0 (прошивка станції 148): відповідь приходить з адреси станції на той
// порт, з якого пішов запит, за 0,1–0,25 с; Bat.GetStatus ця прошивка не розуміє (Parse error).
// Поки модуль батареї станції не відповідає її модулю керування (20.12.2026 так було під час оновлення
// прошивки батареї), станція відповідає, але заряд і ємність у відповіді нульові. Справжній нуль заряду
// виглядає інакше: bat_cap — паспортна ємність (5120 Вт·год і при 81 %, і при 100 %). Тому відповідь
// «bat_soc 0 і bat_cap 0» відкидаємо: заряд на сайті застаріє і сайт покаже, що станція не відповідає.

static const bool MS_ENABLED = strlen(MARSTEK_IP) > 0;

#define MS_NO_REPLY (-1) // відповіді немає або вона не розбирається
#define MS_EMPTY (-2)    // станція відповіла, але даних батареї в неї зараз немає

/** Невід'ємне ціле число з поля `key` (у лапках, як у JSON) або −1, якщо поля немає чи там не число. */
static int parse_field(const char *text, const char *key)
{
    const char *p = strstr(text, key);
    if (p == nullptr) {
        return -1;
    }
    p += strlen(key);
    while (*p == ' ' || *p == '\t' || *p == ':') {
        p++;
    }
    if (*p < '0' || *p > '9') {
        return -1;
    }
    int value = 0;
    for (int digits = 0; *p >= '0' && *p <= '9' && digits < 6; p++, digits++) {
        value = value * 10 + (*p - '0');
    }
    return value;
}

/** Заряд із відповіді станції (0–100), MS_EMPTY або MS_NO_REPLY. */
static int parse_bat_soc(const char *text)
{
    if (strstr(text, "\"result\"") == nullptr) {
        return MS_NO_REPLY; // помилка станції або чужий пакет
    }
    const int soc = parse_field(text, "\"bat_soc\"");
    if (soc < 0 || soc > 100) {
        return MS_NO_REPLY;
    }
    if (soc == 0 && parse_field(text, "\"bat_cap\"") == 0) {
        return MS_EMPTY;
    }
    return soc;
}

static char s_ms_reply[512]; // відповідь станції; з нею працює лише задача power

/** Один запит до станції. Повертає текст відповіді (s_ms_reply) або nullptr, якщо станція не відповіла.
 *  Поки чекаємо відповідь, задача спить, процесор може піти в легкий сон. */
static const char *marstek_exchange(const char *request)
{
    struct sockaddr_in to = {};
    to.sin_family = AF_INET;
    to.sin_port = htons(MARSTEK_PORT);
    if (inet_aton(MARSTEK_IP, &to.sin_addr) == 0) {
        return nullptr;
    }
    const char *answer = nullptr;
    const int fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (fd >= 0) {
        struct timeval timeout = {};
        timeout.tv_sec = MS_TIMEOUT_MS / 1000;
        timeout.tv_usec = (MS_TIMEOUT_MS % 1000) * 1000;
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
        const uint32_t started = now_ms();
        if (sendto(fd, request, strlen(request), 0, (struct sockaddr *)&to, sizeof(to)) > 0) {
            while (now_ms() - started < MS_TIMEOUT_MS) {
                struct sockaddr_in from = {};
                socklen_t from_len = sizeof(from);
                const int n = recvfrom(fd, s_ms_reply, sizeof(s_ms_reply) - 1, 0, (struct sockaddr *)&from, &from_len);
                if (n <= 0) {
                    break; // час вийшов
                }
                if (from.sin_addr.s_addr != to.sin_addr.s_addr) {
                    continue; // пакет не від станції
                }
                s_ms_reply[n] = 0;
                answer = s_ms_reply;
                break;
            }
        }
        closesocket(fd);
    }
    return answer;
}

/** Заряд у відсотках, MS_EMPTY або MS_NO_REPLY. */
static int marstek_request()
{
    const char *reply = marstek_exchange("{\"id\":1,\"method\":\"ES.GetStatus\",\"params\":{\"id\":0}}");
    return reply ? parse_bat_soc(reply) : MS_NO_REPLY;
}

/** Режим із відповіді ES.GetMode: MODE_UPS, MODE_OTHER або MODE_UNKNOWN (відповідь не розібрано).
 *  Станція пише режим словом ("UPS", "Manual", "Auto", "AI", "Passive"); за описами спільноти деякі
 *  прошивки пишуть числом, де UPS — це 4. */
static int parse_mode(const char *text)
{
    if (strstr(text, "\"result\"") == nullptr) {
        return MODE_UNKNOWN;
    }
    const char *p = strstr(text, "\"mode\"");
    if (p == nullptr) {
        return MODE_UNKNOWN;
    }
    p += strlen("\"mode\"");
    while (*p == ' ' || *p == '\t' || *p == ':') {
        p++;
    }
    if (*p == '"') {
        p++;
        const char *end = strchr(p, '"');
        if (end == nullptr || end == p || end - p > 15) {
            return MODE_UNKNOWN;
        }
        const bool ups = end - p == 3 && (p[0] == 'U' || p[0] == 'u') && (p[1] == 'P' || p[1] == 'p') &&
                         (p[2] == 'S' || p[2] == 's');
        return ups ? MODE_UPS : MODE_OTHER;
    }
    if (*p >= '0' && *p <= '9' && (p[1] < '0' || p[1] > '9')) {
        return *p == '4' ? MODE_UPS : MODE_OTHER;
    }
    return MODE_UNKNOWN;
}

/** Чи підтвердила станція команду ("set_result": true). */
static bool parse_set_ok(const char *text)
{
    const char *p = strstr(text, "\"set_result\"");
    if (p == nullptr) {
        return false;
    }
    p += strlen("\"set_result\"");
    while (*p == ' ' || *p == '\t' || *p == ':') {
        p++;
    }
    return strncmp(p, "true", 4) == 0;
}

/** Читає режим станції й повертає її в UPS, якщо вона точно в іншому. Повертає false, якщо режим прочитати не вдалося. */
static bool keep_marstek_ups()
{
    static bool fixed_last_time = false;
    static int skip = 0;
    const char *reply = marstek_exchange("{\"id\":1,\"method\":\"ES.GetMode\",\"params\":{\"id\":0}}");
    const int mode = reply ? parse_mode(reply) : MODE_UNKNOWN;
    s_mode_tries++;
    if (mode == MODE_UNKNOWN) {
        s_mode_misses++;
        return false; // не знаємо — не чіпаємо; останній відомий режим лишається зі своїм часом
    }
    s_mode = mode;
    s_mode_ms = now_ms();
    if (mode == MODE_UPS) {
        fixed_last_time = false;
        skip = 0;
        return true;
    }
    if (skip > 0) {
        skip--;
        return true;
    }
    if (fixed_last_time) {
        skip = MODE_SKIP_AFTER_REPEAT; // минулого разу команда пройшла, а режим знову не UPS
    }
    vTaskDelay(pdMS_TO_TICKS(MS_RETRY_GAP_MS));
    reply = marstek_exchange(
        "{\"id\":1,\"method\":\"ES.SetMode\",\"params\":{\"id\":0,\"config\":{\"mode\":\"UPS\",\"ups_cfg\":{\"enable\":1}}}}");
    if (reply && parse_set_ok(reply)) {
        s_mode_fixes++;
        fixed_last_time = true;
        printf("power: станція Marstek була не в режимі UPS, повернуто\n");
    } else {
        s_mode_fix_fails++;
        fixed_last_time = false;
        printf("power: станція Marstek не в режимі UPS, команду вона не підтвердила\n");
    }
    return true;
}

/** Питає станцію, за потреби повторює. `s_ms_fails` рахує хвилини, коли не вдалася жодна спроба. */
static void ask_marstek()
{
    for (int attempt = 0; attempt < MS_ATTEMPTS; attempt++) {
        if (attempt > 0) {
            vTaskDelay(pdMS_TO_TICKS(MS_RETRY_GAP_MS));
        }
        const int soc = marstek_request();
        if (soc == MS_EMPTY) {
            // Станція на зв'язку, тож повторювати нема чого і рідше питати теж: старий заряд не чіпаємо.
            s_ms_fails = 0;
            s_ms_empty++;
            return;
        }
        if (soc >= 0) {
            s_msoc = soc;
            s_msoc_ms = now_ms();
            s_ms_fails = 0;
            s_ms_retries += attempt;
            return;
        }
    }
    if (s_ms_fails < 1000000) {
        s_ms_fails++;
    }
}

// ---------- задача ----------

static void power_task(void *arg)
{
    ble_setup();
    TickType_t last_wake = xTaskGetTickCount();
    bool mode_due = false; // час перевірити режим станції Marstek
    for (;;) {
        const uint32_t cycle = s_cycles.fetch_add(1);
        const uint32_t ble_every = s_ble_misses >= BLE_MISSES_FOR_RARE ? BLE_RARE_EVERY_CYCLES : BLE_EVERY_CYCLES;
        if (cycle % ble_every == 1) {
            listen_ecoflow();
        }
        wifi_ap_record_t ap;
        if (esp_wifi_sta_get_ap_info(&ap) == ESP_OK) { // без Wi-Fi мовчання індикатора нічого не означає
            measure();
            // Станцію Marstek питаємо в інший цикл, ніж слухаємо Bluetooth: радіо одне на всіх.
            const uint32_t ms_every = s_ms_fails >= MS_FAILS_FOR_RARE ? MS_RARE_EVERY_CYCLES : MS_EVERY_CYCLES;
            if (MS_ENABLED && cycle % ms_every == 2) {
                ask_marstek();
            }
            // Режим — в окремий цикл (ні Bluetooth, ні запиту заряду) і лише коли станція відповідає.
            if (cycle % MODE_EVERY_CYCLES == 3) {
                mode_due = true;
            }
            if (MS_ENABLED && MARSTEK_KEEP_UPS && mode_due && cycle % 3 == 0 && s_ms_fails == 0 && s_msoc >= 0) {
                mode_due = !keep_marstek_ups();
            }
        }
        vTaskDelayUntil(&last_wake, pdMS_TO_TICKS(CYCLE_MS));
    }
}

void power_monitor_start(void)
{
    if (strlen(INDICATOR_IP) == 0) {
        return;
    }
    if (!ping_setup()) {
        return;
    }
    s_enabled = true;
    xTaskCreate(power_task, "power", 4096, nullptr, 2, nullptr);
}

void power_monitor_get(power_state_t *out)
{
    out->enabled = s_enabled;
    out->known = s_known;
    out->power = s_power;
    out->failed_cycles = s_failed;
    out->first_fail_ms = s_first_fail_ms;
    out->cycles = s_cycles;
    out->ble_ready = s_ble_ready;
    out->soc = s_soc;
    out->soc_ms = s_soc_ms;
    out->soc_rssi = s_soc_rssi;
    out->ms_enabled = MS_ENABLED;
    out->msoc = s_msoc;
    out->msoc_ms = s_msoc_ms;
    out->ms_fails = s_ms_fails;
    out->ms_retries = s_ms_retries;
    out->ms_empty = s_ms_empty;
    out->mode = s_mode;
    out->mode_ms = s_mode_ms;
    out->mode_fixes = s_mode_fixes;
    out->mode_fix_fails = s_mode_fix_fails;
    out->mode_tries = s_mode_tries;
    out->mode_misses = s_mode_misses;
}
