import { CONFIG } from "@/data/config";
import type { PortfolioEnv } from "@/lib/ai/env";

const CALCOM_API_BASE = "https://api.cal.com/v2";
const CALCOM_TIMEOUT_MS = 8000;
const DEFAULT_RANGE_MS = 7 * 24 * 60 * 60 * 1000;

export type AvailableSlotsResult = {
  configured: boolean;
  bookingUrl: string;
  timeZone: string;
  slots: Array<{ start: string }>;
  note?: string;
};

export type BookMeetingInput = {
  start: string;
  name: string;
  email: string;
  timeZone: string;
  notes?: string;
};

export type BookMeetingResult = {
  ok: boolean;
  configured: boolean;
  bookingUrl: string;
  bookingUid?: string;
  start?: string;
  meetingUrl?: string;
  message: string;
};

export function getPublicCalUrl(): string {
  const slug = CONFIG.contact.calLink?.trim();
  return slug ? `https://cal.com/${slug}` : "https://portfolio.brianmoir.dev/contact";
}

function getCalConfig(env: PortfolioEnv): {
  apiKey: string;
  eventTypeId: number;
} | null {
  const apiKey = env.CALCOM_API_KEY?.trim();
  const rawEventTypeId = env.CALCOM_EVENT_TYPE_ID?.trim();
  const eventTypeId = rawEventTypeId ? Number(rawEventTypeId) : NaN;
  if (!apiKey || !Number.isFinite(eventTypeId) || eventTypeId <= 0) {
    return null;
  }
  return { apiKey, eventTypeId };
}

export function isCalConfigured(env: PortfolioEnv): boolean {
  return getCalConfig(env) !== null;
}

/**
 * Fetch available Cal.com booking slots via Cal.com API v2.
 * Falls back cleanly to the public booking URL when API credentials aren't set.
 */
export async function getAvailableSlots(
  env: PortfolioEnv,
  params: {
    startDate?: string;
    endDate?: string;
    timeZone?: string;
  },
): Promise<AvailableSlotsResult> {
  const bookingUrl = getPublicCalUrl();
  const timeZone = params.timeZone?.trim() || "America/New_York";
  const cfg = getCalConfig(env);

  if (!cfg) {
    return {
      configured: false,
      bookingUrl,
      timeZone,
      slots: [],
      note: `Direct calendar API isn't connected yet. Share ${bookingUrl} so the visitor can pick a time directly.`,
    };
  }

  const now = new Date();
  const requestedStart =
    params.startDate && !Number.isNaN(Date.parse(params.startDate))
      ? new Date(params.startDate)
      : now;
  const startDate = requestedStart.getTime() < now.getTime() ? now : requestedStart;
  const requestedEnd =
    params.endDate && !Number.isNaN(Date.parse(params.endDate))
      ? new Date(params.endDate)
      : null;
  const endDate =
    requestedEnd && requestedEnd.getTime() > startDate.getTime()
      ? requestedEnd
      : new Date(startDate.getTime() + DEFAULT_RANGE_MS);
  const startTime = startDate.toISOString();
  const endTime = endDate.toISOString();

  const url = new URL(`${CALCOM_API_BASE}/slots/available`);
  url.searchParams.set("eventTypeId", String(cfg.eventTypeId));
  url.searchParams.set("startTime", startTime);
  url.searchParams.set("endTime", endTime);
  url.searchParams.set("timeZone", timeZone);

  try {
    const res = await fetch(url.toString(), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "cal-api-version": "2024-09-04",
      },
      signal: AbortSignal.timeout(CALCOM_TIMEOUT_MS),
    });

    if (!res.ok) {
      return {
        configured: true,
        bookingUrl,
        timeZone,
        slots: [],
        note: `Cal.com availability lookup returned HTTP ${res.status}. Offer ${bookingUrl} as a fallback.`,
      };
    }

    const json = (await res.json()) as {
      data?: { slots?: Record<string, Array<{ time?: string; start?: string }>> };
    };
    const grouped = json?.data?.slots ?? {};
    const flattened: Array<{ start: string }> = [];
    for (const daySlots of Object.values(grouped)) {
      if (!Array.isArray(daySlots)) continue;
      for (const s of daySlots) {
        const start = s.start ?? s.time;
        if (start) flattened.push({ start });
      }
    }

    return {
      configured: true,
      bookingUrl,
      timeZone,
      slots: flattened.slice(0, 12),
      note:
        flattened.length === 0
          ? `No open slots found in that date range. The visitor can check more dates at ${bookingUrl}.`
          : undefined,
    };
  } catch (err) {
    return {
      configured: true,
      bookingUrl,
      timeZone,
      slots: [],
      note: `Could not reach Cal.com (${err instanceof Error ? err.message : "network error"}). Offer ${bookingUrl} instead.`,
    };
  }
}

/**
 * Create a Cal.com v2 booking for a visitor after confirming name, email, and slot.
 */
export async function bookMeeting(
  env: PortfolioEnv,
  input: BookMeetingInput,
): Promise<BookMeetingResult> {
  const bookingUrl = getPublicCalUrl();
  const cfg = getCalConfig(env);

  if (!cfg) {
    const prefilled = new URL(bookingUrl);
    if (input.name) prefilled.searchParams.set("name", input.name);
    if (input.email) prefilled.searchParams.set("email", input.email);
    if (input.notes) prefilled.searchParams.set("notes", input.notes);
    return {
      ok: false,
      configured: false,
      bookingUrl: prefilled.toString(),
      message: `Instant booking API is not enabled yet. Please complete your booking here: ${prefilled.toString()}`,
    };
  }

  try {
    const res = await fetch(`${CALCOM_API_BASE}/bookings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
        "cal-api-version": "2024-08-13",
      },
      body: JSON.stringify({
        start: input.start,
        eventTypeId: cfg.eventTypeId,
        attendee: {
          name: input.name,
          email: input.email,
          timeZone: input.timeZone || "America/New_York",
        },
        ...(input.notes ? { bookingFieldsResponses: { notes: input.notes } } : {}),
      }),
      signal: AbortSignal.timeout(CALCOM_TIMEOUT_MS),
    });

    const data = (await res.json().catch(() => ({}))) as {
      data?: {
        uid?: string;
        start?: string;
        meetingUrl?: string;
      };
      error?: { message?: string };
      message?: string;
    };

    if (!res.ok) {
      return {
        ok: false,
        configured: true,
        bookingUrl,
        message:
          data?.error?.message ??
          data?.message ??
          `Could not book that slot (HTTP ${res.status}). You can book directly at ${bookingUrl}.`,
      };
    }

    return {
      ok: true,
      configured: true,
      bookingUrl,
      bookingUid: data?.data?.uid,
      start: data?.data?.start ?? input.start,
      meetingUrl: data?.data?.meetingUrl,
      message: "Meeting booked! A calendar invite has been sent to your email.",
    };
  } catch (err) {
    return {
      ok: false,
      configured: true,
      bookingUrl,
      message: `Booking request failed (${err instanceof Error ? err.message : "network error"}). You can book directly at ${bookingUrl}.`,
    };
  }
}
