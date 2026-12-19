// Монітор світла на тій самій платі: пінг пристрою-індикатора в розетці без резерву і заряд
// зарядних станцій: EcoFlow — з її Bluetooth-оголошення, Marstek — запитом у локальній мережі.
// Логіка світла та сама, що у прошивці ../../firmware (ESP32-C3, Arduino): два невдалі цикли
// поспіль означають «світла немає».
#pragma once

#include <stdbool.h>
#include <stdint.h>

typedef struct {
    bool enabled;         // у secrets.h задано адресу індикатора
    bool known;           // уже є перше надійне вимірювання
    bool power;           // світло є
    int failed_cycles;    // невдалих циклів поспіль
    uint32_t first_fail_ms; // коли почався перший невдалий цикл: справжній початок відключення
    uint32_t cycles;      // скільки циклів вимірювання пройшло
    bool ble_ready;       // Bluetooth запущено й станцію задано
    int soc;              // останній почутий заряд станції EcoFlow, % (−1 — ще не чули)
    uint32_t soc_ms;      // коли почуто
    int soc_rssi;
    bool ms_enabled;      // у secrets.h задано адресу станції Marstek
    int msoc;             // останній прочитаний заряд станції Marstek, % (−1 — ще не читали)
    uint32_t msoc_ms;     // коли прочитано
    int ms_fails;         // хвилин поспіль, коли станція не відповіла на жодну зі спроб
    uint32_t ms_retries;  // скільки повторних спроб знадобилося від запуску (показник того, як часто станція мовчить)
} power_state_t;

/** Запускає задачу вимірювання. Без INDICATOR_IP у secrets.h нічого не робить. */
void power_monitor_start(void);

/** Знімок поточного стану. */
void power_monitor_get(power_state_t *out);
