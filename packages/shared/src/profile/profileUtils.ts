import type {
  Availability,
  AvailabilitySlot,
  DayOfWeek,
  User,
} from "../types/user";
import { DAYS_OF_WEEK } from "../types/user";

export const DEFAULT_AVAILABILITY_SLOT: AvailabilitySlot = {
  day: "mon",
  from: "18:00",
  to: "21:00",
};

export const TIME_24H_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

export type AvailabilityValidationResult =
  | { valid: true }
  | { valid: false; reason: "invalid_time" | "invalid_range"; message: string };

export function createDefaultAvailabilitySlot(): AvailabilitySlot {
  return { ...DEFAULT_AVAILABILITY_SLOT };
}

export function addAvailabilitySlot(
  slots: AvailabilitySlot[],
): AvailabilitySlot[] {
  return [...slots, createDefaultAvailabilitySlot()];
}

export function updateAvailabilitySlot(
  slots: AvailabilitySlot[],
  index: number,
  patch: Partial<AvailabilitySlot>,
): AvailabilitySlot[] {
  return slots.map((slot, i) => (i === index ? { ...slot, ...patch } : slot));
}

export function removeAvailabilitySlot(
  slots: AvailabilitySlot[],
  index: number,
): AvailabilitySlot[] {
  return slots.filter((_, i) => i !== index);
}

export function nextDayOfWeek(day: DayOfWeek): DayOfWeek {
  return DAYS_OF_WEEK[(DAYS_OF_WEEK.indexOf(day) + 1) % DAYS_OF_WEEK.length];
}

export function cycleAvailabilitySlotDay(
  slots: AvailabilitySlot[],
  index: number,
): AvailabilitySlot[] {
  return slots.map((slot, i) =>
    i === index ? { ...slot, day: nextDayOfWeek(slot.day) } : slot,
  );
}

export function validateAvailabilitySlots(
  slots: AvailabilitySlot[],
): AvailabilityValidationResult {
  for (const slot of slots) {
    if (!TIME_24H_PATTERN.test(slot.from) || !TIME_24H_PATTERN.test(slot.to)) {
      return {
        valid: false,
        reason: "invalid_time",
        message: "Times must be in HH:MM 24-hour format.",
      };
    }
    if (slot.from >= slot.to) {
      return {
        valid: false,
        reason: "invalid_range",
        message: "Each slot must end after it starts.",
      };
    }
  }

  return { valid: true };
}

export function buildAvailability(
  slots: AvailabilitySlot[],
  note: string,
): Availability {
  const trimmedNote = note.trim();
  return {
    slots,
    ...(trimmedNote && { note: trimmedNote }),
  };
}

export interface ProfileFormValues {
  displayName: string;
  email: string;
  phone: string;
  allowEmail: boolean;
  allowSMS: boolean;
  allowInApp: boolean;
  tipsEnabled: boolean;
  availabilitySlots: AvailabilitySlot[];
  availabilityNote: string;
  selectedDivisionId: string;
}

export function buildUserProfileUpdates(
  values: ProfileFormValues,
): Partial<User> {
  return {
    displayName: values.displayName.trim(),
    email: values.email.trim().toLowerCase() || undefined,
    phone: values.phone.trim() || undefined,
    contactPreferences: {
      allowEmail: values.allowEmail,
      allowSMS: values.allowSMS,
      allowInApp: values.allowInApp,
    },
    tipsEnabled: values.tipsEnabled,
    availability: buildAvailability(
      values.availabilitySlots,
      values.availabilityNote,
    ),
    divisionId: values.selectedDivisionId || undefined,
  };
}

/** The subset of a `users/{uid}` document that decides what its profile shares. */
export interface ProfileContactSource {
  email?: unknown;
  phone?: unknown;
  contactPreferences?: { allowEmail?: unknown; allowSMS?: unknown } | null;
  isRegistered?: unknown;
  accountDeleted?: unknown;
  mergedIntoUserId?: unknown;
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * The contact details a player's division may see on `profiles/{uid}`: their email
 * while they allow email, their phone while they allow texts and calls. Nothing is
 * shared for a roster placeholder (a leader typed those details, the person never
 * agreed to share them), a deleted account, or a placeholder merged into another.
 * Missing preferences share nothing.
 */
export function profileContactFields(
  user: ProfileContactSource | null | undefined,
): { contactEmail?: string; contactPhone?: string } {
  if (!user) return {};
  if (user.isRegistered === false || user.accountDeleted === true || user.mergedIntoUserId) return {};
  const prefs = user.contactPreferences ?? {};
  const contactEmail = prefs.allowEmail === true ? trimmedString(user.email)?.toLowerCase() : undefined;
  const contactPhone = prefs.allowSMS === true ? trimmedString(user.phone) : undefined;
  return {
    ...(contactEmail ? { contactEmail } : {}),
    ...(contactPhone ? { contactPhone } : {}),
  };
}
