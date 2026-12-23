# Графік ДТЕК для Victron GX

Цей fork раз на годину отримує плановий графік із сайту ДТЕК для Київської області, групи 2.2, та публікує його у файлі `schedule.json` у гілці `artifacts`. Node-RED на GX читає цей файл і додає орієнтовний час до повідомлень про фактичне зникнення чи відновлення мережі.

Графік є прогнозом ДТЕК. Фактичний стан мережі визначає Victron GX. Telegram-токен для цього fork не потрібен; окремих повідомлень із графіком він не надсилає.

## Налаштування GitHub

### 1. Додайте змінні групи

У репозиторії відкрийте **Settings → Secrets and variables → Actions → Variables** та створіть:

| Name | Value |
| --- | --- |
| `REGION` | `kr` |
| `GROUP` | `2.2` |

### 2. Дозвольте workflow зберігати графік

Відкрийте **Settings → Actions → General**. У **Workflow permissions** виберіть **Read and write permissions** і натисніть **Save**. Це потрібно, щоб GitHub Actions міг оновлювати гілку `artifacts`.

### 3. Запустіть перше отримання графіка

Відкрийте вкладку **Actions**, виберіть **Run power outages schedule generator** та натисніть **Run workflow**. Якщо GitHub запропонує дозволити workflow для fork, підтвердьте це.

Після успішного запуску з'явиться гілка `artifacts` із файлом `schedule.json`. Публічне посилання для Node-RED:

`https://raw.githubusercontent.com/a0672151668-dev/dtek-schedule/artifacts/schedule.json`

Workflow також запускається щогодини. GitHub може виконувати заплановані запуски із затримкою, тому час у повідомленнях Victron є орієнтовним. Якщо дані не оновлювалися понад 6 годин, Node-RED їх не показуватиме.

## Формат даних

Приклад структури:

```json
{
  "source": "DTEK KREM",
  "region": "kr",
  "group": "GPV2.2",
  "updatedAt": "час оновлення графіка на сайті ДТЕК",
  "fetchedAtIso": "час отримання даних",
  "available": true,
  "schedule": [
    {
      "day": "today",
      "date": "2026-12-23",
      "intervals": [
        { "begin": "14:30", "end": "18:30" }
      ]
    }
  ]
}
```

Якщо формат сайту ДТЕК зміниться або він буде недоступний, запуск workflow завершиться помилкою. Після відновлення роботи наступний запуск спробує отримати графік знову.
