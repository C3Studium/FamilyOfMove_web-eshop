"use client"

import {
  useId,
  type ChangeEvent,
  type InputHTMLAttributes,
  type ReactNode,
} from "react"

import { PHONE_PREFIXES, splitPhone } from "@modules/common/components/phone-input"

import f from "./form.module.scss"

/**
 * Pole formuláře pokladny (`.fd` prototypu): popisek verzálkami, rámeček
 * s tvrdým žlutým stínem při psaní a hláška pod polem, když něco chybí.
 */
type FieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, "className"> & {
  label: ReactNode
  /** Drobná poznámka u popisku („pro dopravce", „nepovinné"). */
  hint?: ReactNode
  /** Hláška chyby (zobrazí se jen s `invalid`). */
  error?: string
  invalid?: boolean
  wide?: boolean
  /** `datalist` s návrhy (našeptávač adres, obce podle PSČ). */
  suggestions?: { value: string; label?: string }[]
}

export function Field({
  label,
  hint,
  error,
  invalid = false,
  wide = false,
  suggestions,
  id,
  ...input
}: FieldProps) {
  const autoId = useId()
  const fieldId = id ?? autoId
  const listId = suggestions?.length ? `${fieldId}-list` : undefined
  const errorId = error ? `${fieldId}-err` : undefined

  return (
    <div className={[f.fd, wide ? f.w : "", invalid ? f.err : ""].filter(Boolean).join(" ")}>
      <label htmlFor={fieldId}>
        {label}
        {hint ? <em>{hint}</em> : null}
      </label>
      <input
        id={fieldId}
        list={listId}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? errorId : undefined}
        {...input}
      />
      {listId && (
        <datalist id={listId}>
          {suggestions!.map((option) => (
            <option key={`${option.value}|${option.label ?? ""}`} value={option.value} label={option.label} />
          ))}
        </datalist>
      )}
      {error ? (
        <span id={errorId} className={f.em} role={invalid ? "alert" : undefined}>
          {invalid ? error : ""}
        </span>
      ) : null}
    </div>
  )
}

/**
 * Telefon s předvolbou — tatáž dohoda jako `PhoneInput` (common): skrytý
 * input s `name` nese složené číslo „+420 603 123 456", viditelná pole jméno
 * nemají. Prázdné číslo = prázdná hodnota (nepovinné pole neodešle jen „+420").
 */
const composePhone = (dial: string, number: string): string => {
  const trimmed = number.trim()
  if (!trimmed) return ""
  if (trimmed.startsWith("+")) return trimmed
  return `${dial} ${trimmed}`
}

export function PhoneField({
  label,
  hint,
  name,
  value,
  onValue,
  countryCode,
  wide = true,
  testId,
}: {
  label: ReactNode
  hint?: ReactNode
  name: string
  value: string
  onValue: (value: string) => void
  countryCode: string
  wide?: boolean
  testId?: string
}) {
  const id = useId()
  const fallbackDial =
    PHONE_PREFIXES.find((prefix) => prefix.code === countryCode.toLowerCase())?.dial ?? "+420"
  const { dial, number } = splitPhone(value, fallbackDial)

  return (
    <div className={[f.fd, wide ? f.w : ""].filter(Boolean).join(" ")}>
      <label htmlFor={id}>
        {label}
        {hint ? <em>{hint}</em> : null}
      </label>
      <div className={f.phone}>
        <select
          aria-label="Předvolba"
          value={dial}
          onChange={(event) => onValue(composePhone(event.target.value, number))}
        >
          {PHONE_PREFIXES.map((prefix) => (
            <option key={prefix.code} value={prefix.dial}>
              {prefix.dial}
            </option>
          ))}
        </select>
        <input
          id={id}
          type="tel"
          inputMode="tel"
          autoComplete="tel-national"
          value={number}
          onChange={(event: ChangeEvent<HTMLInputElement>) =>
            onValue(composePhone(dial, event.target.value))
          }
          data-testid={testId}
        />
      </div>
      <input type="hidden" name={name} value={value} />
    </div>
  )
}

/** Zaškrtávátko (`.chk` prototypu): vlastní čtvereček, kyselá výplň. */
export function Check({
  checked,
  onChange,
  name,
  children,
  invalid = false,
  testId,
  lineId,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  name?: string
  children: ReactNode
  invalid?: boolean
  testId?: string
  lineId?: string
}) {
  return (
    <label className={[f.chk, invalid ? f.err : ""].filter(Boolean).join(" ")}>
      <input
        type="checkbox"
        name={name}
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        aria-invalid={invalid || undefined}
        data-testid={testId}
        data-line-id={lineId}
      />
      <i aria-hidden="true" />
      <span>{children}</span>
    </label>
  )
}
