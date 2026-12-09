"use client";

import type { CSSProperties } from "react";
import { setActiveDivision, useDivisionOptions } from "@tennis/firebase-client";
import { InlineAlert, color, inputStyle, space, type, useAsyncAction } from "./ui";

/**
 * Picks which of the account's divisions is active: the one the dashboard, Matches,
 * opponent search, and direct-message search show. Renders nothing for an account in
 * one division. The change goes through the `setActiveDivision` callable, and the
 * page follows once the account's user document updates.
 */
export function DivisionSwitcher({
  uid,
  activeDivisionId,
  style,
}: {
  uid: string | null | undefined;
  activeDivisionId: string | null | undefined;
  style?: CSSProperties;
}): React.JSX.Element | null {
  const options = useDivisionOptions(uid, activeDivisionId ?? undefined);
  const change = useAsyncAction((divisionId: string) => setActiveDivision(divisionId), {
    successMessage: "Division changed.",
    errorMessage: "Couldn't change your division. Try again.",
  });
  if (options.length < 2) return null;
  return (
    <div style={{ ...styles.wrap, ...style }}>
      <label style={styles.label}>
        Division
        <select
          style={styles.select}
          value={activeDivisionId ?? ""}
          aria-busy={change.pending || undefined}
          onChange={(event) => {
            if (event.target.value && event.target.value !== activeDivisionId) {
              void change.run(event.target.value);
            }
          }}
        >
          {options.map((option) => (
            <option key={option.id} value={option.id}>
              {option.name}
            </option>
          ))}
        </select>
      </label>
      {change.error ? <InlineAlert tone="error">{change.error}</InlineAlert> : null}
    </div>
  );
}

const styles = {
  wrap: { display: "grid", gap: space.xs, marginBottom: space.md },
  label: { display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap", ...type.label, color: color.ink },
  select: { ...inputStyle, width: "auto", fontWeight: 400 },
} satisfies Record<string, CSSProperties>;
