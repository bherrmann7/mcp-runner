import {WorkflowRunner} from '../index.js';
import {execFileSync} from 'child_process';
import {fileURLToPath} from 'url';
import CONFIG from '../config.js';

const ADB_PATH = `${process.env.HOME}/Library/Android/sdk/platform-tools/adb`;

// Parse command line arguments
const args = process.argv.slice(2);
const NO_ALARM = args.includes('-na') || args.includes('--no-alarm');
const NO_EMAIL = args.includes('-ne') || args.includes('--no-email');
// Which google-calendar-mcp account to read mail from, and how many subjects to show.
const EMAIL_ACCOUNT = 'work';
const EMAIL_COUNT = 20;
// Optional day offset from today (e.g. `1` = tomorrow, `2` = day after).
// When provided, it overrides the default today/after-5pm behavior.
const dayOffsetArg = args.find(a => /^-?\d+$/.test(a));
const DAY_OFFSET = dayOffsetArg !== undefined ? parseInt(dayOffsetArg, 10) : null;

// Max's wake-up times. Thursday flips between early and late every week, and
// Friday is always the opposite of Thursday. ANCHOR is a Thursday that was early.
const MAX_EARLY_THURSDAY_ANCHOR = new Date(2026, 11, 3); // Thu Dec 3, 2026
const MAX_EARLY = [7, 30];
const MAX_LATE = [9, 30];
// Bob's own wake-up time on days with events.
const WAKE_UP = [7, 30];

/**
 * Max's wake-up [hour, minute] for the given date, or null if he has no shift.
 */
function maxWakeTime(date) {
    const day = date.getDay(); // 0 Sun .. 6 Sat
    if (day === 3 || day === 6) return MAX_EARLY; // Wed, Sat
    if (day !== 4 && day !== 5) return null;

    // Find this week's Thursday and count whole weeks from the anchor.
    const thursday = new Date(date.getFullYear(), date.getMonth(), date.getDate() - (day - 4));
    const weeks = Math.round((thursday - MAX_EARLY_THURSDAY_ANCHOR) / (7 * 24 * 60 * 60 * 1000));
    const earlyThursday = weeks % 2 === 0;
    const early = day === 4 ? earlyThursday : !earlyThursday;
    return early ? MAX_EARLY : MAX_LATE;
}

function isAllDay(event) {
    const start = new Date(event.Start);
    const end = new Date(event.End);
    const diffHours = (end - start) / (1000 * 60 * 60);
    return diffHours > 0 && diffHours % 24 === 0;
}

function formatEventsTable(events) {
    const fmtTime = (e) => {
        if (isAllDay(e)) return 'All Day';
        const opts = { hour: '2-digit', minute: '2-digit', hour12: true };
        const start = new Date(e.Start).toLocaleTimeString('en-US', opts);
        const end = e.End ? new Date(e.End).toLocaleTimeString('en-US', opts) : '';
        return end ? `${start} - ${end}` : start;
    };

    const shortCal = (e) => {
        if (e.IsPrimary) return e.Account;
        return e.CalendarName.split('@')[0];
    };

    // Timed events first, then all-day
    const timed = events.filter(e => !isAllDay(e));
    const allDay = events.filter(e => isAllDay(e));
    const ordered = [...timed, ...allDay];

    // Build rows: each event produces 1+ rows (extra for location)
    // Blank rows between events for readability
    const rows = [];
    for (let i = 0; i < ordered.length; i++) {
        const e = ordered[i];
        const isSeparator = i === timed.length && timed.length > 0;
        if (i > 0 && !isSeparator) {
            rows.push({ time: '', cal: '', desc: '', sep: false });
        }
        rows.push({ time: fmtTime(e), cal: shortCal(e), desc: e.Summary || 'No title', sep: isSeparator });
        if (e.Location) {
            rows.push({ time: '', cal: '', desc: `@ ${e.Location}`, sep: false });
        }
    }

    // Column widths
    const timeW = Math.max(4, ...rows.map(r => r.time.length));
    const calW = Math.max(8, ...rows.map(r => r.cal.length));
    const descW = Math.max(11, ...rows.map(r => r.desc.length));

    const pad = (s, w) => s + ' '.repeat(Math.max(0, w - s.length));
    const hr = (l, m, r) => l + '─'.repeat(timeW + 2) + m + '─'.repeat(calW + 2) + m + '─'.repeat(descW + 2) + r;
    const row = (t, c, d) => `│ ${pad(t, timeW)} │ ${pad(c, calW)} │ ${pad(d, descW)} │`;

    const lines = [];
    lines.push(hr('┌', '┬', '┐'));
    lines.push(row('Time', 'Calendar', 'Description'));
    lines.push(hr('├', '┼', '┤'));
    for (const r of rows) {
        if (r.sep) lines.push(hr('├', '┼', '┤'));
        lines.push(row(r.time, r.cal, r.desc));
    }
    lines.push(hr('└', '┴', '┘'));

    return lines.join('\n');
}

/**
 * When events share the same start and end time across calendars,
 * keep the one with more information (i.e. has a title).
 */
function deduplicateEvents(events) {
    const groups = new Map();
    for (const event of events) {
        const key = `${event.Start}|${event.End}`;
        if (!groups.has(key)) {
            groups.set(key, []);
        }
        groups.get(key).push(event);
    }

    const result = [];
    for (const group of groups.values()) {
        if (group.length === 1) {
            result.push(group[0]);
        } else {
            // Prefer events that have a title (Summary)
            const withTitle = group.filter(e => e.Summary && e.Summary.trim());
            if (withTitle.length > 0) {
                result.push(...withTitle);
            } else {
                result.push(group[0]);
            }
        }
    }
    return result;
}

/**
 * Show tomorrow's calendar events from all calendars for work account
 */
const CALENDAR_SERVER = `${process.env.HOME}/prj/google-calendar-mcp-server`;

/** One or more calendars could not be read. `problems` is [{ account, calendar?, message }]. */
class CalendarError extends Error {
    constructor(problems) {
        super(problems.map(p => `${p.account}${p.calendar ? ` / ${p.calendar}` : ''}: ${p.message}`).join('; '));
        this.problems = problems;
    }
}

/** What to do about one calendar problem, judged from its message. */
function repairStep({ account, calendar, message }) {
    const signIn = `sign in again: ${CALENDAR_SERVER}/bin/Debug/net9.0/GoogleCalendarMcpServer --auth ${account}\n` +
        `        (if this happens about weekly, the Google Cloud project's OAuth consent screen is in\n` +
        `        "Testing", which expires sign-ins after 7 days; publish it to "In production")`;
    if (/invalid_grant|expired|revoked|unauthori[sz]ed|401|invalid_client|token/i.test(message)) return signIn;
    if (/timed out/i.test(message)) return `the server is probably waiting on a browser login; ${signIn}`;
    if (/ENOENT|spawn|Connection closed|EACCES/i.test(message)) {
        return `the calendar server won't start; rebuild it: cd ${CALENDAR_SERVER} && dotnet build`;
    }
    if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|network|No such host|HttpRequest/i.test(message)) {
        return 'no connection to Google: check the network, then run again';
    }
    if (calendar && /not ?found|404|forbidden|403/i.test(message)) {
        return `"${calendar}" is no longer shared with ${account}: re-share it, or remove it from that account's calendar list`;
    }
    return `unrecognised error; try signing in again: ${CALENDAR_SERVER}/bin/Debug/net9.0/GoogleCalendarMcpServer --auth ${account}`;
}

/**
 * Print what failed and how to fix it, then put one alarm on the phone two
 * minutes out so the failure reaches the watch too. Alarms already on the
 * phone are left alone.
 */
async function reportCalendarFailure(error) {
    const problems = error.problems ?? [{ account: 'all', message: error.message }];
    console.log('\n:: \u274c CALENDAR FAILED - NO ALARMS SET ::\n');
    console.log('   Meetings could be missing, so the phone\'s alarms were not changed.\n');
    for (const problem of problems) {
        const where = problem.calendar ? `${problem.account} / ${problem.calendar}` : problem.account;
        console.log(`   \u2022 ${where}: ${problem.message}`);
        console.log(`     Fix: ${repairStep(problem)}\n`);
    }
    console.log('   Then run this script again.');
    process.exitCode = 1;

    if (NO_ALARM) return;
    try {
        const deviceId = getConnectedDevice();
        const when = new Date(Date.now() + 2 * 60 * 1000);
        await setAlarm(deviceId, when.getHours(), when.getMinutes(), 'CALENDAR FAILED check meetings');
        console.log(`   Set a ${when.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} "CALENDAR FAILED" alarm on the phone`);
    } catch {
        // No phone: the console report above is all there is.
    }
}

/**
 * Every event on the given day across the work and home calendars, deduplicated
 * and sorted by start time. Throws CalendarError if any calendar can't be read.
 */
async function fetchEvents(mcpManager, date) {
    const dayAfter = new Date(date);
    dayAfter.setDate(dayAfter.getDate() + 1);

    // Format dates in local timezone to avoid UTC conversion issues
    const formatLocalDate = (date) => {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    };

    const timeMin = formatLocalDate(date) + 'T00:00:00';
    const timeMax = formatLocalDate(dayAfter) + 'T00:00:00';

    const accounts = ['work', 'home'];
    let allEvents = [];
    // Any calendar that can't be read fails the whole fetch: a partial day would
    // silently leave meetings without alarms.
    const problems = [];
    const result = async (args, tool) => {
        const response = await mcpManager.callTool('google-calendar', tool, args);
        const text = response?.content?.[0]?.text;
        if (!text) throw new Error('empty response from the calendar server');
        const data = JSON.parse(text);
        if (data.error) throw new Error(data.error);
        return data;
    };

    for (const account of accounts) {
        let calendars;
        try {
            calendars = (await result({account}, 'list_calendars')).Calendars || [];
            if (calendars.length === 0) throw new Error('no calendars returned');
        } catch (error) {
            problems.push({ account, message: error.message });
            continue;
        }

        for (const calendar of calendars) {
            try {
                const eventsData = await result({
                    account,
                    calendarId: calendar.Id,
                    timeMin: timeMin,
                    timeMax: timeMax,
                    maxResults: 250
                }, 'list_events');
                for (const event of eventsData.Events || []) {
                    event.CalendarName = calendar.Summary;
                    event.CalendarId = calendar.Id;
                    event.IsPrimary = calendar.Primary || false;
                    event.Account = account;
                    allEvents.push(event);
                }
            } catch (error) {
                problems.push({ account, calendar: calendar.Summary, message: error.message });
            }
        }
    }
    if (problems.length > 0) throw new CalendarError(problems);

    // Deduplicate: when events share the same start+end time, keep the
    // one with more information (has a title). This handles the home
    // calendar mirroring work events without titles.
    allEvents = deduplicateEvents(allEvents);

    // Sort all events by start time
    allEvents.sort((a, b) => {
        const timeA = new Date(a.Start);
        const timeB = new Date(b.Start);
        return timeA - timeB;
    });

    return allEvents;
}

async function showTomorrowEvents(mcpManager) {
    try {
        // Calculate target date based on current time
        const now = new Date();
        const targetDate = new Date();

        // An explicit day offset wins; otherwise after 5pm use tomorrow, else today.
        if (DAY_OFFSET !== null) {
            targetDate.setDate(targetDate.getDate() + DAY_OFFSET);
        } else if (now.getHours() >= 17) {
            targetDate.setDate(targetDate.getDate() + 1);
        }

        const allEvents = await fetchEvents(mcpManager, targetDate);

        // Display which day we're showing
        let dayLabel;
        if (DAY_OFFSET !== null) {
            dayLabel = DAY_OFFSET === 0 ? "TODAY"
                : DAY_OFFSET === 1 ? "TOMORROW"
                : `+${DAY_OFFSET} DAYS`;
        } else {
            dayLabel = now.getHours() >= 17 ? "TOMORROW" : "TODAY";
        }
        const dayName = targetDate.toLocaleDateString('en-US', { weekday: 'short' });
        const monthDay = targetDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

        console.log(`\n:: ${dayLabel} - ${dayName} ${monthDay} ::`);

        // Max's wake-up shows in the table like an event, but stays out of
        // `events`: the alarm plan adds his alarm itself.
        const maxWake = maxWakeTime(targetDate);
        const shown = maxWake
            ? [...allEvents, {
                Start: at(targetDate, maxWake).toISOString(),
                CalendarName: 'max',
                Summary: `Max wakes up (${maxWake === MAX_EARLY ? 'early' : 'late'})`,
            }].sort((a, b) => new Date(a.Start) - new Date(b.Start))
            : allEvents;
        if (shown.length > 0) console.log('\n' + formatEventsTable(shown));

        if (allEvents.length > 0) {

            return {
                success: true,
                eventsCount: allEvents.length,
                date: targetDate.toLocaleDateString(),
                targetDate,
                events: allEvents,
            };

        } else {
            if (shown.length === 0) console.log("\n🎉 No events scheduled");
            return {
                success: true,
                eventsCount: 0,
                date: targetDate.toLocaleDateString(),
                targetDate,
                events: [],
                calendarSummary: {}
            };
        }

    } catch (error) {
        return {error};
    }
}

/**
 * "Mon, 14 Sep 2026 11:15:57 +0000" -> "Sep 14  7:15am" in local time,
 * padded so the subjects line up. Unparsable dates yield blank padding.
 */
function formatMessageDate(rawDate) {
    const width = 15;
    const date = rawDate ? new Date(rawDate) : null;
    if (!date || isNaN(date)) return ' '.repeat(width);

    const day = date.toLocaleDateString('en-US', { month: 'short', day: '2-digit' });
    const time = date
        .toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true })
        .replace(' ', '')
        .toLowerCase();
    return `${day} ${time.padStart(7)}`.padEnd(width);
}

/**
 * List inbox subjects for the work Google account.
 * Read-only; a failure here must never stop the alarms from being set.
 */
async function showWorkEmail(mcpManager) {
    try {
        const data = await mcpManager.callToolJson('google-calendar', 'list_messages', {
            account: EMAIL_ACCOUNT,
            query: 'in:inbox',
            maxResults: EMAIL_COUNT
        });

        if (data.error) {
            console.log(`\n:: EMAIL ::\n\n   \u26a0\ufe0f  ${data.error}`);
            return;
        }

        console.log(`\n:: EMAIL - ${data.UserEmail} ::\n`);

        const messages = data.Messages || [];
        if (messages.length === 0) {
            console.log('   \ud83c\udf89 Inbox empty');
            return;
        }

        for (const message of messages) {
            const marker = message.IsUnread ? '\u2022' : ' ';
            console.log(` ${marker} ${formatMessageDate(message.Date)}  ${message.Subject || '(no subject)'}`);
        }
    } catch (error) {
        console.log(`\n:: EMAIL ::\n\n   \u26a0\ufe0f  Failed to read mail: ${error.message}`);
    }
}

/** `date` at hour:minute. */
function at(date, [hour, minute]) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute);
}

/**
 * The day an alarm set now for hour:minute will ring. A phone alarm has no
 * date: it rings the next time that clock time comes round.
 */
function ringDay(now, time) {
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return at(today, time) > now
        ? today
        : new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
}

const sameDay = (a, b) => a.toDateString() === b.toDateString();

/**
 * The alarms to set, as { time: [hour, minute], label }.
 *
 * Morning alarms follow the day they will ring on, which after a 9am sync is
 * tomorrow:
 * - "Check on Max" at 7:30 or 9:30 when Max works at that time that day.
 * - "wake up" at 7:30 when that day has events. When Max is up at 7:30 too, the
 *   two become one "Wake up Max" alarm.
 *
 * The rest belong to the day shown (`day`, with its `events`) and are skipped
 * once their time has passed, since they would otherwise ring a day late:
 * - "exercise" at noon, on a day with events.
 * - One 5 minutes before each timed event, except crystal's.
 */
async function planAlarms(mcpManager, day, events) {
    const now = new Date();
    const eventsOn = async date => sameDay(date, day) ? events : fetchEvents(mcpManager, date);
    const alarms = [];

    const wakeDay = ringDay(now, WAKE_UP);
    const wakeUp = (await eventsOn(wakeDay)).length > 0;
    let wakeWithMax = false;
    for (const time of [MAX_EARLY, MAX_LATE]) {
        const maxWake = maxWakeTime(ringDay(now, time));
        if (maxWake !== time) continue;
        if (wakeUp && time[0] === WAKE_UP[0] && time[1] === WAKE_UP[1]) {
            wakeWithMax = true;
        } else {
            alarms.push({ time, label: "Check on Max" });
        }
    }
    if (wakeUp) alarms.push({ time: WAKE_UP, label: wakeWithMax ? "Wake up Max" : "wake up" });

    const upcoming = date => date > now && sameDay(ringDay(now, [date.getHours(), date.getMinutes()]), date);
    if (events.length > 0 && upcoming(at(day, [12, 0]))) {
        alarms.push({ time: [12, 0], label: "exercise" });
    }
    for (const event of events) {
        if (isAllDay(event)) continue;
        const calLabel = event.IsPrimary ? event.Account : event.CalendarName.split('@')[0];
        if (calLabel === 'crystal') continue;
        const before = new Date(event.Start);
        before.setMinutes(before.getMinutes() - 5);
        if (!upcoming(before)) continue;
        alarms.push({ time: [before.getHours(), before.getMinutes()], label: event.Summary || 'No title' });
    }
    return alarms;
}

/**
 * Delete every alarm on the phone, then set `alarms`. A day with nothing to set
 * still clears, so yesterday's alarms never carry over.
 */
async function setAlarms(alarms) {
    const deviceId = getConnectedDevice();
    await clearAlarms(deviceId);
    for (const { time: [hour, minute], label } of alarms) {
        await setAlarm(deviceId, hour, minute, label);
        console.log(`   Set ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} ${label}`);
    }
    // Leave the phone on its home screen rather than in the Clock app
    adbShell(deviceId, 'input keyevent KEYCODE_HOME');
}

/**
 * The daily briefing: calendar, then mail, then alarms. Alarms go last because
 * each one costs a two second pause on the phone.
 */
async function dailyBriefing(mcpManager) {
    const result = await showTomorrowEvents(mcpManager);

    if (!NO_EMAIL) {
        await showWorkEmail(mcpManager);
    }

    if (result.error) {
        await reportCalendarFailure(result.error);
    } else {
        let alarms;
        try {
            alarms = await planAlarms(mcpManager, result.targetDate, result.events);
        } catch (error) {
            await reportCalendarFailure(error); // reading tomorrow's calendar failed
        }
        if (alarms && NO_ALARM) {
            console.log('\n:: ALARMS - not set on the phone (-na) ::\n');
            if (alarms.length === 0) console.log('   (none)');
            const byTime = [...alarms].sort((a, b) => a.time[0] * 60 + a.time[1] - (b.time[0] * 60 + b.time[1]));
            for (const { time: [hour, minute], label } of byTime) {
                console.log(`   ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} ${label}`);
            }
        } else if (alarms) {
            await setAlarms(alarms);
        }
    }

    return result;
}

function getConnectedDevice() {
    try {
        const devicesOutput = execFileSync(ADB_PATH, ['devices'], { encoding: 'utf8' });

        // Parse the output to find connected devices
        const lines = devicesOutput.split('\n');
        const notReady = [];
        for (const line of lines) {
            // Skip header and empty lines
            if (line.includes('List of devices') || !line.trim()) continue;

            // Device line format: "device_id    state"
            const match = line.match(/^(\S+)\s+(\S+)/);
            if (!match) continue;
            if (match[2] === 'device') {
                return match[1];
            }
            notReady.push({ id: match[1], state: match[2] });
        }

        if (notReady.length > 0) {
            const hints = {
                unauthorized: 'unlock the phone and accept the "Allow USB debugging?" prompt (check "Always allow"); if no prompt appears, toggle USB debugging off and on in Developer options to make it reappear',
                offline: 'replug the cable or run "adb kill-server" and try again',
            };
            const details = notReady
                .map(({ id, state }) => `${id} is ${state}${hints[state] ? ` — ${hints[state]}` : ''}`)
                .join('; ');
            throw new Error(`Phone connected but not ready: ${details}`);
        }

        throw new Error('No device connected');
    } catch (error) {
        console.error('Failed to get connected device:', error.message);
        throw error;
    }
}

const CLOCK_PACKAGE = 'com.google.android.deskclock';
const CLOCK_ID = `${CLOCK_PACKAGE}:id`;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function adbShell(deviceId, command) {
    return execFileSync(ADB_PATH, ['-s', deviceId, 'shell', command], { encoding: 'utf8' });
}

/** The screen's view tree, as uiautomator XML. */
function dumpUi(deviceId) {
    return adbShell(deviceId, 'uiautomator dump /sdcard/window_dump.xml >/dev/null && cat /sdcard/window_dump.xml');
}

/** [x1, y1, x2, y2] of the first view whose attributes match `pattern`, or null. */
function findBounds(ui, pattern) {
    for (const node of ui.match(/<node [^>]*>/g) || []) {
        if (!pattern.test(node)) continue;
        const b = node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
        if (b) return b.slice(1).map(Number);
    }
    return null;
}

function tap(deviceId, x, y) {
    adbShell(deviceId, `input tap ${Math.round(x)} ${Math.round(y)}`);
}

const isLocked = deviceId => adbShell(deviceId, 'dumpsys window').includes('isKeyguardShowing=true');

/** Wake the screen and wait up to two minutes for the phone to be unlocked. */
async function waitForUnlock(deviceId) {
    adbShell(deviceId, 'input keyevent KEYCODE_WAKEUP');
    if (!isLocked(deviceId)) return true;
    console.log('   \ud83d\udd12 Unlock the phone to continue (waiting up to 2 minutes)...');
    for (let waited = 0; waited < 120000; waited += 2000) {
        await sleep(2000);
        if (!isLocked(deviceId)) {
            await sleep(1000); // let the home screen settle before driving the Clock app
            return true;
        }
    }
    return false;
}

/**
 * Leave the phone with no alarms at all, so the day's alarms are the only ones:
 *
 * 1. Clear the Clock app's data. Android has no intent that deletes alarms, and
 *    this needs no root. It also resets Clock settings.
 * 2. Open the Clock app and tap "Sync Alarms" on the "Sync phone and watch
 *    alarms" prompt that the clear brings back.
 * 3. Delete the two switched-off alarms the Clock app recreates (8:30 Mon-Fri,
 *    9:00 Sat & Sun) by opening each card and tapping Delete. Only switched-off
 *    alarms are deleted, so a mistake here can never remove a live one.
 *
 * Steps 2 and 3 tap the screen, so they need the phone unlocked: wait for that
 * before clearing anything. It stays awake on USB (`adb shell svc power stayon
 * usb`), but plugging it in doesn't unlock it.
 */
async function clearAlarms(deviceId) {
    console.log('\n:: ALARMS ::\n');
    const unlocked = await waitForUnlock(deviceId);

    adbShell(deviceId, `pm clear ${CLOCK_PACKAGE}`);
    console.log('   Cleared all alarms');

    if (!unlocked) {
        console.log('   \u26a0\ufe0f  Phone stayed locked: answer the Clock app\'s watch-sync prompt and delete its two default alarms by hand');
        return;
    }

    adbShell(deviceId, 'am start -a android.intent.action.SHOW_ALARMS');
    let ui = '';
    let synced = false;
    for (let attempt = 0; attempt < 6 && !synced; attempt++) {
        await sleep(1500);
        ui = dumpUi(deviceId);
        const button = findBounds(ui, new RegExp(`resource-id="${CLOCK_ID}/alarm_sync_promotion_next"`));
        if (button) {
            tap(deviceId, (button[0] + button[2]) / 2, (button[1] + button[3]) / 2);
            console.log('   Answered "Sync Alarms" on the watch-sync prompt');
            synced = true;
            await sleep(1500);
        } else if (ui.includes(`${CLOCK_ID}/alarm_card"`)) {
            break; // alarm list is up with no prompt
        }
    }
    if (!synced) console.log('   No watch-sync prompt appeared');

    const offCard = new RegExp(`resource-id="${CLOCK_ID}/alarm_card"[^>]*content-desc="[^"]*currently disabled`);
    let deleted = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
        const card = findBounds(dumpUi(deviceId), offCard);
        if (!card) break;
        // Tap the card's header strip, clear of the time (opens a picker) and the
        // switch, to open its Edit screen. The first tap after the sync prompt is
        // swallowed, so try twice.
        let del = null;
        for (let t = 0; t < 2 && !del; t++) {
            tap(deviceId, card[0] + (card[2] - card[0]) * 0.65, card[1] + (card[3] - card[1]) * 0.2);
            await sleep(1500);
            del = findBounds(dumpUi(deviceId), new RegExp(`resource-id="${CLOCK_ID}/delete_button"`));
        }
        if (!del) break;
        tap(deviceId, (del[0] + del[2]) / 2, (del[1] + del[3]) / 2);
        deleted++;
        await sleep(1500);
    }
    console.log(`   Deleted ${deleted} default alarm${deleted === 1 ? '' : 's'}`);
}

async function setAlarm(deviceId, hour, minute, message) {
    // Strip shell metacharacters to prevent command injection via event titles
    const safeMessage = message.replace(/["`$\\;|&<>(){}[\]!#~*?]/g, '');

    const amCommand = `am start -a android.intent.action.SET_ALARM --ei android.intent.extra.alarm.HOUR ${hour} --ei android.intent.extra.alarm.MINUTES ${minute} --es android.intent.extra.alarm.MESSAGE "${safeMessage}" --ez android.intent.extra.alarm.VIBRATE true`;

    execFileSync(ADB_PATH, [
        '-s', deviceId, 'shell',
        amCommand
    ], { encoding: 'utf8' });

    // Wait for the Android alarm UI to settle before sending the next intent
    await new Promise(resolve => setTimeout(resolve, 2000));
}

async function main() {
    const runner = new WorkflowRunner(CONFIG.servers);

    try {
        await runner.run(dailyBriefing);
        console.log();
    } catch (error) {
        console.error("Script failed:", error);
        process.exit(1);
    }
    process.exit(process.exitCode ?? 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main();
}
