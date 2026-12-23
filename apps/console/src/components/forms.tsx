import { type ReactNode, useId } from "react";
import { ApiError } from "../client/api.ts";
import { changeFailureMessage, fieldErrors } from "../client/form-errors.ts";

export { fieldErrors };

/**
 * What went wrong with a change, apart from what is shown beside a field. `fields` names the fields
 * this form shows; problems with any other field are listed here, so none goes unseen.
 */
export function FormError({
  error,
  fields,
}: {
  error: unknown;
  fields: readonly string[];
}) {
  if (!error) return null;
  const errors = fieldErrors(error);
  const shown = Object.keys(errors).filter((field) => fields.includes(field));
  const other = Object.entries(errors).filter(
    ([field]) => !fields.includes(field),
  );
  const requestId = error instanceof ApiError ? error.requestId : undefined;
  const validation =
    error instanceof ApiError && error.code === "VALIDATION_FAILED";
  return (
    <div role="alert" className="text-sm text-red-800">
      {shown.length > 0 ? (
        <p>Some values need changes. See the highlighted fields.</p>
      ) : (
        other.length === 0 &&
        !validation && (
          <p>
            {changeFailureMessage(error)}
            {requestId && ` Reference: ${requestId}`}
          </p>
        )
      )}
      {(other.length > 0 || (validation && shown.length === 0)) && (
        <>
          <p>The request was refused:</p>
          <ul className="list-disc pl-5">
            {other.map(([field, message]) => (
              <li key={field}>
                {field}: {message}
              </li>
            ))}
            {other.length === 0 && <li>{changeFailureMessage(error)}</li>}
          </ul>
        </>
      )}
    </div>
  );
}

export function TextField({
  label,
  name,
  value,
  onChange,
  error,
  hint,
  required = false,
  pattern,
  maxLength,
  multiline = false,
  type = "text",
}: {
  type?: "text" | "email";
  label: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | undefined;
  hint?: string;
  required?: boolean;
  pattern?: string;
  maxLength?: number;
  multiline?: boolean;
}) {
  const id = useId();
  const described = [hint && `${id}-hint`, error && `${id}-error`]
    .filter(Boolean)
    .join(" ");
  const common = {
    id,
    name,
    value,
    required,
    maxLength,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": described || undefined,
    className: `mt-1 block w-full rounded-md border px-3 py-2 ${error ? "border-red-600" : "border-slate-300"}`,
  };
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
        {!required && (
          <span className="font-normal text-slate-500"> (optional)</span>
        )}
      </label>
      {multiline ? (
        <textarea
          {...common}
          rows={3}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : (
        <input
          {...common}
          type={type}
          pattern={pattern}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      {hint && (
        <p id={`${id}-hint`} className="mt-1 text-sm text-slate-600">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="mt-1 text-sm text-red-800">
          {error}
        </p>
      )}
    </div>
  );
}

export function SubmitButton({
  pending,
  pendingLabel = "Saving…",
  children,
}: {
  pending: boolean;
  pendingLabel?: string;
  children: ReactNode;
}) {
  return (
    // aria-disabled rather than disabled, so that focus stays on the button while saving.
    // Forms ignore a submission while one is pending.
    <button
      type="submit"
      aria-disabled={pending}
      className="rounded-md bg-blue-700 px-4 py-2 font-medium text-white hover:bg-blue-800 aria-disabled:opacity-60"
    >
      {pending ? pendingLabel : children}
    </button>
  );
}

/** A collapsible form section, closed until the user opens it. Native, so it works by keyboard. */
export function FormSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <details className="rounded-md border border-slate-200 bg-white p-4">
      <summary className="cursor-pointer font-medium text-blue-800">
        {title}
      </summary>
      <div className="mt-4">{children}</div>
    </details>
  );
}
