"use client"

import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { ButtonHTMLAttributes, FormHTMLAttributes, ReactNode } from "react"

import { Arrow, cx, ui } from "../../FomAccount/ui"
import styles from "./style.module.scss"

type SupportHeaderProps = {
  eyebrow: ReactNode
  title: ReactNode
  description: ReactNode
}

export function SupportPanel({ children }: { children: ReactNode }) {
  return <div className={styles.panel}>{children}</div>
}

export function SupportHeader({
  eyebrow,
  title,
  description,
}: SupportHeaderProps) {
  return (
    <header className={styles.header}>
      <p className={styles.eyebrow}>{eyebrow}</p>
      <h2 className={styles.title}>{title}</h2>
      <p className={styles.description}>{description}</p>
    </header>
  )
}

export function SupportForm(props: FormHTMLAttributes<HTMLFormElement>) {
  return <form {...props} />
}

type SupportFieldProps = {
  label: string
  htmlFor?: string
  children: ReactNode
}

export function SupportField({
  label,
  htmlFor,
  children,
}: SupportFieldProps) {
  return (
    <div className={ui.fd}>
      <label htmlFor={htmlFor}>{label}</label>
      <div className={ui.addon}>{children}</div>
    </div>
  )
}

type SupportButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary"
}

export function SupportButton({
  children,
  variant = "primary",
  ...props
}: SupportButtonProps) {
  return (
    <button {...props} className={cx(ui.cta, ui.ctaW, styles.action, variant === "primary" && ui.ctaK)}>
      <span>{children}</span>
      <Arrow />
    </button>
  )
}

type SupportLinkProps = {
  href: string
  label: string
  children: ReactNode
}

export function SupportLink({ href, label, children }: SupportLinkProps) {
  return (
    <LocalizedClientLink href={href} className={styles.route}>
      <span className={styles.label}>{label}</span>
      <br />
      <strong>{children}</strong>
    </LocalizedClientLink>
  )
}

/** Totéž jako `SupportLink`, jen akce na místě (tlačítko), ne přechod jinam. */
export function SupportAction({
  onClick,
  label,
  children,
}: {
  onClick: () => void
  label: string
  children: ReactNode
}) {
  return (
    <button type="button" onClick={onClick} className={styles.route}>
      <span className={styles.label}>{label}</span>
      <br />
      <strong>{children}</strong>
    </button>
  )
}

export function SupportLinks({ children }: { children: ReactNode }) {
  return (
    <nav className={styles.routes} aria-label="Další možnosti přístupu">
      {children}
    </nav>
  )
}

type SupportNoticeProps = {
  eyebrow?: ReactNode
  tone?: "neutral" | "success" | "error"
  children: ReactNode
}

export function SupportNotice({
  eyebrow,
  tone = "neutral",
  children,
}: SupportNoticeProps) {
  return (
    <div className={cx(styles.notice, tone !== "neutral" && styles[tone])} role="status">
      {eyebrow && <small className={styles.label}>{eyebrow}</small>}
      <p>{children}</p>
    </div>
  )
}

export function SupportEmail({ children }: { children: ReactNode }) {
  return (
    <div className={styles.email}>
      <span className={styles.label}>Doručovací adresa</span>
      <strong>{children}</strong>
    </div>
  )
}

export function PasswordToggle({
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button {...props} type="button">
      {children}
    </button>
  )
}
