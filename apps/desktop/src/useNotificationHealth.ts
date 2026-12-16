import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DoctorReport, RuntimeEvent } from "@todocue/shared";
import { client, native, platform } from "./bridge.js";
import { describeError } from "./errors.js";
import { notificationStatus, openSettingsFailureLabel, requestResultLabel, testResultLabel } from "./notification.js";
import {
  autoRequestRecorded, isReminderEvent, notificationBanner, recordAutoRequest, retryResultLabel, shouldAutoRequest,
  type BannerActionType,
} from "./notificationBanner.js";
import type { NotifyInput } from "./toast.js";

/** Re-read the doctor report this often while the panel is on screen. */
export const POLL_MS = 60_000;
/** Reminder events arrive in bursts (a fire, then its status update); read once after they settle. */
const EVENT_DEBOUNCE_MS = 800;

/**
 * Keeps the panel's view of "will reminders actually reach me" fresh and runs the strip's actions.
 * Refreshes on connect, on window focus (coming back from System Settings), when the page becomes
 * visible, on reminder events and every minute while visible. The first time a never-asked
 * notifier is seen in the desktop app it asks for permission once.
 *
 * Everything reads through refs, so the long-lived listeners never act on a stale render.
 */
export function useNotificationHealth({ online, language, notify }: {
  online: boolean;
  language: string;
  notify: (input: NotifyInput) => void;
}) {
  const [doctor, setDoctor] = useState<DoctorReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [acknowledgedFailed, setAcknowledgedFailed] = useState(0);
  const alive = useRef(true);
  const generation = useRef(0);
  const inFlight = useRef<Promise<DoctorReport | null> | null>(null);
  const busyRef = useRef(false);
  const sessionRequested = useRef(false);
  const languageRef = useRef(language);
  languageRef.current = language;
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const failedRef = useRef(0);
  failedRef.current = doctor?.reminders?.failed ?? 0;

  const refresh = useCallback(async (force = false): Promise<DoctorReport | null> => {
    if (!onlineRef.current || (platform === "windows" && document.hidden)) return null;
    if (platform === "windows" && !force && inFlight.current) return inFlight.current;
    const request = ++generation.current;
    const report = client.doctor().catch(() => null);
    inFlight.current = report;
    try {
      const next = await report;
      if (next && alive.current && request === generation.current) setDoctor(next);
      return next;
    } finally {
      if (inFlight.current === report) inFlight.current = null;
    }
  }, []);

  const askOnce = useCallback(async (report: DoctorReport) => {
    if (platform === "windows" || !native || !onlineRef.current) return;
    const home = report.home;
    if (!shouldAutoRequest(report, { alreadyRequested: autoRequestRecorded(home), sessionRequested: sessionRequested.current })) return;
    // Mark first: if the request throws or the app quits mid-prompt, it must not prompt again.
    sessionRequested.current = true;
    recordAutoRequest(home);
    try {
      const result = await client.requestNotificationAuthorization();
      if (result.requeued > 0) notifyRef.current({ message: requestResultLabel(result, platform, languageRef.current) });
    } catch {
      // The strip offers "允许通知" if this did not take.
    }
    await refresh();
  }, [refresh]);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; generation.current++; inFlight.current = null; };
  }, []);

  useEffect(() => {
    if (!online) {
      generation.current++;
      inFlight.current = null;
      return;
    }
    void refresh().then(report => { if (report && alive.current) void askOnce(report); });
  }, [online, refresh, askOnce]);

  useEffect(() => {
    if (!online) return;
    const update = () => { if (document.visibilityState !== "hidden") void refresh(); };
    let timer: ReturnType<typeof setInterval> | undefined;
    const restartPolling = () => {
      clearInterval(timer);
      if (!document.hidden) timer = setInterval(update, POLL_MS);
    };
    const onVisibility = () => { restartPolling(); update(); };
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", onVisibility);
    restartPolling();
    return () => {
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", onVisibility);
      clearInterval(timer);
    };
  }, [online, refresh]);

  const eventTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(eventTimer.current), []);
  const onEvent = useCallback((event: RuntimeEvent) => {
    if (!isReminderEvent(event) || eventTimer.current || (platform === "windows" && document.hidden)) return;
    eventTimer.current = setTimeout(() => {
      eventTimer.current = undefined;
      void refresh(true);
    }, EVENT_DEBOUNCE_MS);
  }, [refresh]);

  const banner = useMemo(
    () => (online ? notificationBanner(doctor, { platform, language, acknowledgedFailed }) : null),
    [online, doctor, language, acknowledgedFailed],
  );

  const run = useCallback(async (type: BannerActionType | "test") => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const lang = languageRef.current;
    try {
      if (type === "test") {
        const report = await refresh(true);
        if (report) {
          const status = notificationStatus(report.notifier, platform, lang);
          if (!status.actions.test) {
            notifyRef.current({ message: status.reason, kind: "error" });
            return;
          }
        }
        const result = await client.testNotification();
        notifyRef.current({ message: testResultLabel(result, lang, platform), kind: result.ok ? "info" : "error" });
      } else if (type === "request") {
        const result = await client.requestNotificationAuthorization();
        const denied = result.authorization === "denied" || result.needsSystemSettings;
        notifyRef.current({ message: requestResultLabel(result, platform, lang), kind: denied ? "error" : "info" });
      } else if (type === "openSettings") {
        // Opening the system window is its own feedback; only a failure needs words.
        const { ok } = await client.openNotificationSettings();
        if (!ok) notifyRef.current({ message: openSettingsFailureLabel(platform, lang), kind: "error" });
      } else {
        const { requeued } = await client.retryFailedReminders();
        // The runtime only re-sends the last 24 hours; older failures would otherwise nag forever.
        if (requeued === 0) setAcknowledgedFailed(failedRef.current);
        notifyRef.current({ message: retryResultLabel(requeued, lang) });
      }
    } catch (error) {
      notifyRef.current({ message: describeError(error, lang), kind: "error" });
    } finally {
      busyRef.current = false;
      if (alive.current) setBusy(false);
      if (type !== "openSettings" || platform !== "windows") void refresh(true);
    }
  }, [refresh]);

  return { banner, busy, run, onEvent, refresh };
}
