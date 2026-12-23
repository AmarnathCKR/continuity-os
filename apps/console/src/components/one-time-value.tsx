"use client";

import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Announcement } from "./layout.tsx";

/**
 * A secret the API returns once, such as an invitation link or an agent token. The caller keeps it in
 * memory only, and forgets it when `onDone` runs. The field takes the focus, because the form that
 * had it is gone, and so that the next key press can copy.
 */
export function OneTimeValue({
  label,
  value,
  copyLabel,
  children,
  onDone,
}: {
  label: string;
  value: string;
  copyLabel: string;
  /** What was created, and what to do with the value. */
  children: ReactNode;
  onDone: () => void;
}) {
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState("");
  useEffect(() => field.current?.focus(), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied("Copied.");
    } catch {
      setCopied("Copying failed. Select the text and copy it.");
    }
  };
  return (
    <div className="space-y-3">
      <div role="status" className="space-y-2 text-sm">
        {children}
      </div>
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      <input
        ref={field}
        id={id}
        readOnly
        value={value}
        // Some browsers send the text of fields to a spelling service.
        spellCheck={false}
        autoComplete="off"
        onFocus={(event) => event.target.select()}
        className="block w-full rounded-md border border-slate-300 bg-slate-50 px-3 py-2 font-mono text-sm"
      />
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={() => void copy()}
          className="rounded-md bg-blue-700 px-4 py-2 font-medium text-white hover:bg-blue-800"
        >
          {copyLabel}
        </button>
        <button
          type="button"
          onClick={onDone}
          className="rounded-md border border-slate-300 px-4 py-2 hover:bg-slate-100"
        >
          Done
        </button>
        <Announcement message={copied} />
      </div>
    </div>
  );
}

/** Shown in its place when a repeated request returns what exists already, without its secret. */
export function AlreadyShown({
  children,
  onDone,
}: {
  children: ReactNode;
  onDone: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  return (
    <div
      ref={box}
      role="status"
      tabIndex={-1}
      className="space-y-3 text-sm outline-none"
    >
      {children}
      <button
        type="button"
        onClick={onDone}
        className="rounded-md border border-slate-300 px-3 py-1 hover:bg-slate-100"
      >
        Done
      </button>
    </div>
  );
}
