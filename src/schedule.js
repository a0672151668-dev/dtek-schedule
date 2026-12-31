import { setTimeout as wait } from "node:timers/promises"

import { chromium } from "playwright"

import {
  checkIsNight,
  createInterval,
  deleteLastMessage,
  getCurrentTime,
  getNextDay,
  loadLastMessage,
  loadPinnedMessage,
  requestMessenger,
  saveLastMessage,
  savePinnedMessage,
  sortIntervals,
  useIntervals,
} from "./helpers/index.js"
import {
  Day,
  DayTitle,
  GROUP,
  hours,
  PowerState,
  SHUTDOWNS_DATA_MATCHER,
  SHUTDOWNS_BACKUP_URL,
  SHUTDOWNS_PAGE,
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID,
  TELEGRAM_PIN_MESSAGE,
  RETRIES_TIMEOUT,
  RETRIES_MAX_COUNT,
  REGION,
  SERVICE_MESSAGES_LOOKUP_COUNT,
  SCHEDULE_FILE,
  TELEGRAM_ENABLED,
} from "./constants.js"
import { equals, saveJson, strike, subtract } from "./utils.js"

async function loadShutdownsData({ attempt = 0 } = {}) {
  console.log("🌀 Loading shutdowns data...")

  const browser = await chromium.launch({ headless: true })

  try {
    const browserPage = await browser.newPage()
    await browserPage.goto(SHUTDOWNS_PAGE, {
      waitUntil: "load",
    })

    const html = await browserPage.content()
    const match = html.match(SHUTDOWNS_DATA_MATCHER)

    if (!match) {
      const title = await browserPage.title().catch(() => "unknown")
      throw new Error(
        `DTEK schedule data not found (page title: ${title}, URL: ${browserPage.url()})`
      )
    }

    const data = JSON.parse(match[1])
    const pageText = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").toLocaleLowerCase("uk")
    const emergencyText =
      /екстрен[а-яіїєґ]*\s+відключен[а-яіїєґ]*/u.test(pageText) &&
      /графік[а-яіїєґ]*[^.!?]{0,100}не ді(?:є|ють)/u.test(pageText)
    console.log("✅ Loading shutdowns data finished.")
    return {
      ...data,
      emergency: emergencyText,
      attention: emergencyText ? "Екстрені відключення. Плановий графік не діє." : null,
      source: "DTEK KREM",
      sourceUpdatedAt: data.update ?? null,
    }
  } catch (error) {
    console.error(`❌ Loading shutdowns data failed: ${error.message}.`)
  } finally {
    await browser.close()
  }

  if (attempt < 1) {
    console.log("🌀 Try loading shutdowns data again...")
    await wait(Math.min(RETRIES_TIMEOUT, 2000))
    return await loadShutdownsData({ attempt: attempt + 1 })
  }

  console.warn("🟡 DTEK page did not provide schedule data; trying backup feed.")
  return await loadBackupShutdownsData()
}

async function loadBackupShutdownsData() {
  const response = await fetch(SHUTDOWNS_BACKUP_URL, {
    signal: AbortSignal.timeout(15000),
    headers: { "cache-control": "no-cache" },
  })
  if (!response.ok) {
    throw Error(`Backup schedule feed returned HTTP ${response.status}`)
  }

  const backup = await response.json()
  if (backup.lastUpdateStatus?.ok !== true) {
    throw Error("Backup schedule feed reports an unsuccessful source update")
  }
  if (!backup.fact?.data || !Number.isFinite(Number(backup.fact.today))) {
    throw Error("Backup schedule feed has no usable schedule data")
  }

  console.log(`✅ Backup feed loaded; last updated ${backup.lastUpdated ?? "unknown"}.`)
  const backupUpdatedAt = backup.lastUpdated
    ? new Date(backup.lastUpdated).toLocaleString("uk-UA", {
        timeZone: "Europe/Kyiv",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : null
  return {
    today: Number(backup.fact.today),
    data: backup.fact.data,
    update: backup.fact.update ?? backupUpdatedAt,
    emergency: backup.meta?.emergency === true,
    attention: backup.attention?.text ?? null,
    source: "DTEK KREM · резервне дзеркало outage-data-ua",
    sourceUpdatedAt: backup.lastUpdated ?? backup.lastUpdateStatus?.at ?? null,
  }
}

function generateDaySchedule({ day, states }) {
  if (!states) return null

  console.log("🌀 Generating day schedule...")

  try {
    const [intervals, setIntervals] = useIntervals([])

    hours.forEach((hour) => {
      const state = states[hour + 1]

      switch (state) {
        case PowerState.ON:
          setIntervals(createInterval({ hour, power: true }))
          break

        case PowerState.OFF:
          setIntervals(createInterval({ hour, power: false }))
          break

        case PowerState.HALF_ON:
          setIntervals(createInterval({ hour, endMin: 30, power: true }))
          setIntervals(createInterval({ hour, startMin: 30, power: false }))
          break

        case PowerState.HALF_OFF:
          setIntervals(createInterval({ hour, endMin: 30, power: false }))
          setIntervals(createInterval({ hour, startMin: 30, power: true }))
          break
      }
    })

    console.log("✅ Generating day schedule finished.")

    const isShutdownsExists = intervals.some(({ power }) => !power)
    isShutdownsExists
      ? console.log(`🪫 Power shutdowns detected: ${day}.`)
      : console.log(`🔋 No power shutdowns: ${day}.`)

    return {
      day,
      intervals: isShutdownsExists
        ? intervals.filter(({ power }) => !power)
        : intervals,
    }
  } catch (error) {
    throw Error(`❌ Generating day schedule failed: ${error.message}.`)
  }
}

function generateSchedule({ today, data: days = {} }) {
  console.log("🌀 Generating schedule...")

  return [
    generateDaySchedule({
      day: Day.TODAY,
      states: days[today]?.[GROUP],
    }),
    generateDaySchedule({
      day: Day.TOMORROW,
      states:
        days[
          getNextDay({
            day: today,
            days,
          })
        ]?.[GROUP],
    }),
  ].filter(Boolean)
}

function saveScheduleFeed({
  schedule,
  updatedAt,
  emergency,
  attention,
  source,
  sourceUpdatedAt,
}) {
  const kyivToday = new Date().toLocaleDateString("en-CA", {
    timeZone: "Europe/Kyiv",
  })
  const [year, month, day] = kyivToday.split("-").map(Number)
  const kyivTomorrow = new Date(Date.UTC(year, month - 1, day + 1))
    .toISOString()
    .slice(0, 10)
  const feed = {
    source: source ?? "DTEK KREM",
    region: REGION,
    group: GROUP,
    updatedAt: updatedAt ?? null,
    fetchedAt: getCurrentTime(),
    fetchedAtIso: new Date().toISOString(),
    sourceUpdatedAt: sourceUpdatedAt ?? updatedAt ?? null,
    emergency: emergency === true,
    attention: attention ?? null,
    available: schedule.length > 0,
    schedule: schedule.map(({ day, intervals }) => ({
      day,
      date: day === Day.TOMORROW ? kyivTomorrow : kyivToday,
      // The consumer only needs planned outage intervals.
      intervals: intervals
        .filter(({ power }) => !power)
        .map(({ begin, end }) => ({ begin, end })),
    })),
  }

  saveJson(SCHEDULE_FILE, feed)
  console.log(`🟢 Schedule feed saved to ${SCHEDULE_FILE}.`)
}

function generateDayScheduleText({ day, intervals, previousIntervals = [] }) {
  const outdatedIntervals = subtract(previousIntervals, intervals).map(
    (interval) => ({
      ...interval,
      outdated: true,
    })
  )

  return [
    `<b>${DayTitle[day]}:</b>`,
    ...sortIntervals([...outdatedIntervals, ...intervals]).map(
      ({ begin, end, power, outdated }) => {
        const icon = power ? "🔋" : "🪫"
        const range = `${begin} — ${end}`

        return `${icon} <code>${outdated ? strike(range) : range}</code>`
      }
    ),
  ].join("\n")
}

function generateMessage({ schedule, previousSchedule = [], updatedAt }) {
  console.log("🌀 Generating message...")

  const body = schedule
    .map(({ day, intervals }) =>
      generateDayScheduleText({
        day,
        intervals,
        previousIntervals: previousSchedule.find(
          ({ day: previousDay }) => previousDay === day
        )?.intervals,
      })
    )
    .join("\n\n")

  const footer = [
    `📢 <i>${updatedAt}</i>`,
    `🤖 <i>${getCurrentTime()}</i>`,
  ].join("\n")

  return [body, footer].join("\n\n")
}

async function sendNotification({ schedule, updatedAt, attempt = 0 }) {
  if (!TELEGRAM_BOT_TOKEN) throw Error("❌ Missing telegram bot token.")
  if (!TELEGRAM_CHAT_ID) throw Error("❌ Missing telegram chat id.")

  console.log("🌀 Sending notification...")

  const lastMessage = loadLastMessage() || {}
  const isEdit =
    Boolean(lastMessage.message_id) && equals(lastMessage.schedule, schedule)

  const previousSchedule = isEdit
    ? lastMessage.previousSchedule
    : lastMessage.schedule
  const text = generateMessage({
    schedule,
    previousSchedule,
    updatedAt,
  })

  try {
    const data = await requestMessenger(
      isEdit ? "editMessageText" : "sendMessage",
      {
        text,
        parse_mode: "HTML",
        disable_notification: checkIsNight(),
        message_id: isEdit ? lastMessage.message_id : undefined,
      }
    )

    if (data.description?.includes("not modified")) {
      console.log("🟡 Notification not changed.")
      return
    }
    if (!data.ok) {
      deleteLastMessage()
      throw Error(data.description)
    }

    saveLastMessage({
      ...data.result,
      schedule,
      previousSchedule,
    })

    console.log("🟢 Notification sent.")

    if (!isEdit) await pinNotification(data.result)
  } catch (error) {
    console.error(`❌ Sending notification failed: ${error.message}.`)

    if (attempt < RETRIES_MAX_COUNT) {
      console.log("🌀 Try sending notification again...")
      await wait(RETRIES_TIMEOUT)
      return await sendNotification({
        schedule,
        updatedAt,
        attempt: attempt + 1,
      })
    }

    throw Error(
      `❌ Sending notification failed after ${RETRIES_MAX_COUNT} retries.`
    )
  }
}

async function pinNotification({ message_id }) {
  if (!TELEGRAM_PIN_MESSAGE) return

  console.log("🌀 Pinning notification...")

  const pinnedMessage = loadPinnedMessage()

  try {
    const pinData = await requestMessenger("pinChatMessage", {
      message_id,
      disable_notification: true,
    })
    if (!pinData.ok) throw Error(pinData.description)

    savePinnedMessage({ message_id })

    if (pinnedMessage) {
      const unpinData = await requestMessenger("unpinChatMessage", {
        message_id: pinnedMessage.message_id,
      })
      if (!unpinData.ok) throw Error(unpinData.description)
    }

    await deleteServiceMessages()

    console.log("📌 Notification pinned.")
  } catch (error) {
    console.warn(`⚠️ Pinning notification failed: ${error.message}.`)
  }
}

async function deleteServiceMessages() {
  const { result = [] } = await requestMessenger("getUpdates", {
    offset: -SERVICE_MESSAGES_LOOKUP_COUNT,
    allowed_updates: ["channel_post"],
  })
  for (const { channel_post: post } of result) {
    if (!post?.pinned_message && !post?.new_chat_title) continue
    await requestMessenger("deleteMessage", {
      chat_id: post.chat.id,
      message_id: post.message_id,
    })
  }
}

async function run() {
  const data = await loadShutdownsData()
  const schedule = generateSchedule(data)
  saveScheduleFeed({
    schedule,
    updatedAt: data.update,
    emergency: data.emergency,
    attention: data.attention,
    source: data.source,
    sourceUpdatedAt: data.sourceUpdatedAt,
  })

  if (!TELEGRAM_ENABLED) {
    console.log("ℹ️ Telegram schedule messages are disabled.")
    return
  }
  if (!schedule.length) {
    console.log("🔋 No schedule.")
    return
  }
  await sendNotification({ schedule, updatedAt: data.update })
}

run().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
