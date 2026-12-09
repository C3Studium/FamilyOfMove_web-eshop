import { defineRouteConfig } from "@medusajs/admin-sdk";
import { AcademicCap } from "@medusajs/icons";
import {
  Badge,
  Button,
  Container,
  Drawer,
  Heading,
  Input,
  Label,
  Select,
  Skeleton,
  Switch,
  Text,
  Textarea,
  toast,
} from "@medusajs/ui";
import {
  QueryClientProvider,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { EmptyState } from "../../components/empty-state";
import { CopyId, ExpertToggle, RawData, useExpertMode } from "../../lib/expert-mode";
import { SubTabs } from "../../components/work-tabs";
import { formatCzk } from "../../lib/workbench";
import { sdk } from "../../lib/sdk";
import { ceskaChyba, ceskyText } from "../../lib/ceska-chyba";
import {
  parseTimeOfDay,
  utcFromPragueWallClock,
} from "../../../modules/course/recurrence";
import {
  type CalendarMonth,
  CZECH_WEEKDAYS,
  addMonths,
  buildMonthGrid,
  dayLabel,
  groupByPragueDay,
  monthTitle,
  parseDayKey,
  pragueDayKey,
  pragueMonthOf,
} from "../../lib/course-calendar";
import { CourseDayPicker } from "../../components/course-day-picker";
import { CourseTermWizard } from "../../components/course-term-wizard";
import {
  CourseNoteDrawer,
  CoursePricingDrawer,
} from "../../components/course-bulk-dialogs";
import { adminQueryClient } from "../../lib/query-client"
import { useScrollMemory } from "../../lib/scroll-memory"
import { useUrlState } from "../../lib/url-state"
import { useElementWidth } from "../../components/order-section"
import { NavodTip } from "../../components/navod-tip"

/**
 * Kurzy — terms and reservations in one place (docs/kurzy-system.md).
 *
 * Terms carry the whole pricing story (za jednoho / za dva / skupina od X),
 * reservations carry the people. Every write goes through
 * `/admin/courses/*`; capacity is enforced server-side, so this page never
 * has to reason about races — it just shows what the server said.
 */

type AdminReservation = {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  party_size: number;
  pricing_tier: "single" | "pair" | "group";
  total_price: number;
  /** Zaplaceno celkem (prvotní platba + doplatky − vrácené). */
  paid_amount?: number;
  /** Zbývá doplatit (doplatek po úpravě počtu osob / platba na místě). */
  amount_due?: number;
  payment_method: "online" | "on_site";
  payment_status: "pending" | "paid" | "on_site";
  paid_at: string | null;
  status: "active" | "cancelled";
  cancel_reason: "auto_expired" | "manual" | "term_cancelled" | "customer" | null;
  refunded_at: string | null;
  source: "web" | "manual";
  note: string | null;
  /** Doklad v iDokladu — null, dokud se nevystavil. */
  idoklad_invoice_number: string | null;
  idoklad_pdf_url: string | null;
  /** Žádost o zrušení po uplynutí samoobslužné lhůty; null = nikdy nebyla. */
  cancel_request_status: "pending" | "approved" | "denied" | null;
  cancel_requested_at: string | null;
  cancel_request_note: string | null;
  cancel_decided_at: string | null;
  cancel_decision_note: string | null;
  created_at: string;
};

type AdminWaitlistEntry = {
  id: string;
  name: string;
  email: string | null;
  party_size: number;
  notified_at: string | null;
  created_at: string;
};

type AdminTerm = {
  id: string;
  title: string;
  location: string;
  starts_at: string;
  duration_minutes: number | null;
  capacity: number;
  seats_taken: number;
  seats_left: number;
  price_single: number;
  price_two: number | null;
  group_min: number | null;
  price_group_per_person: number | null;
  status: "draft" | "published" | "cancelled" | "finished";
  note: string | null;
  reservations: AdminReservation[];
  waitlist: AdminWaitlistEntry[];
  waitlist_waiting: number;
};

const queryClient = adminQueryClient;

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

/** Always Europe/Prague, whatever timezone the browser happens to be in. */
const formatPrague = (value: string): string =>
  new Intl.DateTimeFormat("cs-CZ", {
    timeZone: "Europe/Prague",
    weekday: "short",
    day: "numeric",
    month: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));

/** Just the Prague wall-clock time — „17:00". */
const formatPragueTime = (value: string): string =>
  new Intl.DateTimeFormat("cs-CZ", {
    timeZone: "Europe/Prague",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));

const formatDuration = (minutes: number | null): string => {
  if (!minutes) return "";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${rest} min`;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
};

const people = (count: number): string =>
  `${count} ${count === 1 ? "osoba" : count < 5 ? "osoby" : "osob"}`;

const TERM_STATUS: Record<
  AdminTerm["status"],
  { label: string; color: "green" | "grey" | "red" | "blue" }
> = {
  draft: { label: "Koncept", color: "grey" },
  published: { label: "Vypsaný", color: "green" },
  cancelled: { label: "Zrušený", color: "red" },
  finished: { label: "Proběhlý", color: "blue" },
};

const TIER_LABEL: Record<AdminReservation["pricing_tier"], string> = {
  single: "za jednoho",
  pair: "za dva",
  group: "skupina",
};

/** Why the row is cancelled, in words — automatic expiries stand apart. */
const cancelReasonLabel = (reservation: AdminReservation): string => {
  switch (reservation.cancel_reason) {
    case "auto_expired":
      return "zrušeno — nezaplaceno (automaticky)";
    case "term_cancelled":
      return "zrušeno se zrušením termínu";
    case "manual":
      return "zrušeno ručně";
    case "customer":
      return "zrušil zákazník";
    default:
      return "zrušena";
  }
};

/** What still has to happen with the money on a cancelled paid row. */
const cancelledMoneyLabel = (reservation: AdminReservation): string | null => {
  if (reservation.payment_status !== "paid") {
    return null;
  }
  return reservation.refunded_at
    ? "peníze vráceny na kartu"
    : "vrátit peníze ručně";
};

const paymentBadge = (reservation: AdminReservation) => {
  if (reservation.status === "cancelled") {
    return <Badge color="grey">Zrušená</Badge>;
  }
  if (reservation.payment_status === "paid") {
    return <Badge color="green">Zaplaceno kartou</Badge>;
  }
  if (reservation.payment_method === "online") {
    return <Badge color="orange">Čeká na platbu</Badge>;
  }
  return <Badge color="blue">Zaplatí na místě</Badge>;
};

/** Server errors carry Czech, admin-ready messages; transport internals do not. */
const errorMessage = async (error: unknown, fallback: string) => {
  const message =
    error && typeof error === "object" && "message" in error
      ? String((error as { message?: unknown }).message || "").trim()
      : "";
  const looksInternal =
    !message ||
    message.length < 4 ||
    /internal|unauthorized|forbidden|fetch|network|unexpected|error/i.test(
      message
    );
  return looksInternal ? fallback : ceskyText(message, fallback);
};

/* ------------------------------------------------------------------ */
/* Term editor (create + edit)                                         */
/* ------------------------------------------------------------------ */

/**
 * Editing one term: what it is called, where and when it happens, how many fit.
 *
 * Prices and the participant note deliberately live elsewhere now
 * (`components/course-bulk-dialogs.tsx`). Both are things the owner changes
 * for a season rather than for a session, and having them here meant every
 * seasonal price change was a tour of fourteen identical forms. Creating
 * terms is `CourseTermWizard`; this drawer only ever edits an existing one.
 */
const TermEditorDrawer = ({
  term,
  trigger,
}: {
  term: AdminTerm;
  trigger: React.ReactNode;
}) => {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(term.title);
  const [location, setLocation] = useState(term.location);
  const [day, setDay] = useState(() => pragueDayKey(term.starts_at));
  const [time, setTime] = useState(() => formatPragueTime(term.starts_at));
  const [duration, setDuration] = useState(
    term.duration_minutes ? String(term.duration_minutes) : ""
  );
  const [capacity, setCapacity] = useState(String(term.capacity));
  const [status, setStatus] = useState<"draft" | "published" | "finished">(
    term.status === "cancelled" ? "draft" : term.status
  );
  const queryClient = useQueryClient();

  const openWith = (next: boolean) => {
    if (next) {
      setTitle(term.title);
      setLocation(term.location);
      setDay(pragueDayKey(term.starts_at));
      setTime(formatPragueTime(term.starts_at));
      setDuration(term.duration_minutes ? String(term.duration_minutes) : "");
      setCapacity(String(term.capacity));
      setStatus(term.status === "cancelled" ? "draft" : term.status);
    }
    setOpen(next);
  };

  const clock = parseTimeOfDay(time);
  const startsAtIso =
    clock && day
      ? utcFromPragueWallClock({
          ...parseDayKey(day),
          hour: clock.hour,
          minute: clock.minute,
          second: 0,
        }).toISOString()
      : null;

  const capacityNumber = Number(capacity);
  const problems: string[] = [];
  if (!title.trim()) problems.push("Chybí název kurzu.");
  if (!location.trim()) problems.push("Chybí místo konání.");
  if (!day) problems.push("Vyberte v kalendáři den.");
  if (!clock) problems.push("Čas začátku zadejte ve tvaru 17:00.");
  if (!Number.isInteger(capacityNumber) || capacityNumber < 1)
    problems.push("Kapacita musí být aspoň 1 osoba.");
  if (
    Number.isInteger(capacityNumber) &&
    capacityNumber < term.seats_taken
  )
    problems.push(
      `Kapacitu nejde snížit pod už rezervovaná místa (${term.seats_taken}).`
    );

  const save = useMutation({
    mutationFn: () =>
      sdk.client.fetch(`/admin/courses/terms/${term.id}`, {
        method: "PATCH",
        body: {
          title: title.trim(),
          location: location.trim(),
          ...(startsAtIso ? { starts_at: startsAtIso } : {}),
          duration_minutes: duration.trim() ? Number(duration) : null,
          capacity: capacityNumber,
          status,
        },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["course-terms"] });
      toast.success("Termín byl upraven");
      setOpen(false);
    },
    onError: async (error) =>
      toast.error(await errorMessage(error, "Termín se nepodařilo uložit")),
  });

  return (
    <Drawer open={open} onOpenChange={openWith}>
      <Drawer.Trigger asChild>{trigger}</Drawer.Trigger>
      <Drawer.Content className="flex h-full flex-col">
        <Drawer.Header>
          <Drawer.Title>Upravit termín</Drawer.Title>
          <Drawer.Description>
            Kde a kdy se kurz koná a kolik lidí se vejde. Ceny a poznámku
            najdete pod vlastními tlačítky na kartě termínu.
          </Drawer.Description>
        </Drawer.Header>
        <Drawer.Body className="flex-1 overflow-y-auto px-6 py-6">
          <div className="flex flex-col gap-y-6">
            <div className="flex flex-col gap-y-2">
              <Label htmlFor="edit-title">Název</Label>
              <Input
                id="edit-title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>

            <div className="flex flex-col gap-y-2">
              <Label htmlFor="edit-location">Kde</Label>
              <Input
                id="edit-location"
                value={location}
                onChange={(event) => setLocation(event.target.value)}
              />
            </div>

            <div className="flex flex-col gap-y-3">
              <Label>Kdy</Label>
              <CourseDayPicker
                selected={day ? [day] : []}
                // One term stands on one day: a second click moves it there
                // rather than adding a date this drawer could not save.
                onChange={(next) => setDay(next[next.length - 1] ?? "")}
                emptyHint="Klikněte na den, kdy se termín koná."
              />
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <div className="flex flex-col gap-y-2">
                <Label htmlFor="edit-time">Čas začátku</Label>
                <Input
                  id="edit-time"
                  type="time"
                  value={time}
                  onChange={(event) => setTime(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-y-2">
                <Label htmlFor="edit-duration">Délka (minuty)</Label>
                <Input
                  id="edit-duration"
                  inputMode="numeric"
                  value={duration}
                  onChange={(event) => setDuration(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-y-2">
                <Label htmlFor="edit-capacity">Kapacita (osob)</Label>
                <Input
                  id="edit-capacity"
                  inputMode="numeric"
                  value={capacity}
                  onChange={(event) => setCapacity(event.target.value)}
                />
              </div>
            </div>

            <div className="flex flex-col gap-y-2">
              <Label htmlFor="edit-status">Stav</Label>
              <Select
                value={status}
                onValueChange={(value) =>
                  setStatus(value as "draft" | "published" | "finished")
                }
              >
                <Select.Trigger id="edit-status">
                  <Select.Value />
                </Select.Trigger>
                <Select.Content className="z-50">
                  <Select.Item value="published">
                    Vypsaný — lze rezervovat
                  </Select.Item>
                  <Select.Item value="draft">Koncept — na webu není</Select.Item>
                  <Select.Item value="finished">Proběhlý — už se konal</Select.Item>
                </Select.Content>
              </Select>
            </div>

            {problems.length ? (
              <div className="flex flex-col gap-y-1">
                {problems.map((problem) => (
                  <Text key={problem} size="small" className="text-ui-fg-muted">
                    · {problem}
                  </Text>
                ))}
              </div>
            ) : null}
          </div>
        </Drawer.Body>
        <Drawer.Footer>
          <Button variant="secondary" onClick={() => setOpen(false)}>
            Zavřít
          </Button>
          <Button
            variant="primary"
            isLoading={save.isPending}
            disabled={problems.length > 0}
            onClick={() => save.mutate()}
          >
            Uložit změny
          </Button>
        </Drawer.Footer>
      </Drawer.Content>
    </Drawer>
  );
};

/* ------------------------------------------------------------------ */
/* Manual reservation                                                  */
/* ------------------------------------------------------------------ */

const ManualReservationDrawer = ({ term }: { term: AdminTerm }) => {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [partySize, setPartySize] = useState("1");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [note, setNote] = useState("");
  const queryClient = useQueryClient();

  const create = useMutation({
    mutationFn: () =>
      sdk.client.fetch(`/admin/courses/terms/${term.id}/reservations`, {
        method: "POST",
        body: {
          name: name.trim(),
          party_size: Number(partySize),
          email: email.trim() || null,
          phone: phone.trim() || null,
          note: note.trim() || null,
        },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["course-terms"] });
      toast.success("Rezervace byla zapsána");
      setOpen(false);
      setName("");
      setPartySize("1");
      setEmail("");
      setPhone("");
      setNote("");
    },
    onError: async (error) =>
      toast.error(await errorMessage(error, "Rezervaci se nepodařilo zapsat")),
  });

  const valid =
    name.trim().length >= 2 &&
    Number.isInteger(Number(partySize)) &&
    Number(partySize) >= 1;

  return (
    <Drawer open={open} onOpenChange={setOpen}>
      <Drawer.Trigger asChild>
        <Button variant="secondary" size="small">
          Zapsat rezervaci
        </Button>
      </Drawer.Trigger>
      <Drawer.Content className="flex h-full flex-col">
        <Drawer.Header>
          <Drawer.Title>Zapsat rezervaci ručně</Drawer.Title>
          <Drawer.Description>
            Pro telefonické domluvy — stačí jméno a počet lidí. Zaplatí na
            místě.
          </Drawer.Description>
        </Drawer.Header>
        <Drawer.Body className="flex-1 overflow-y-auto px-6 py-6">
          <div className="flex flex-col gap-y-5">
            <div className="bg-ui-bg-subtle rounded-lg px-4 py-3">
              <Text size="small" weight="plus">
                {term.title}
              </Text>
              <Text size="xsmall" className="text-ui-fg-muted mt-1">
                {formatPrague(term.starts_at)} · volných {term.seats_left} z{" "}
                {term.capacity}
              </Text>
            </div>
            <div className="flex flex-col gap-y-2">
              <Label htmlFor="manual-name">Jméno</Label>
              <Input
                id="manual-name"
                value={name}
                placeholder="paní Nováková"
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-y-2">
              <Label htmlFor="manual-count">Počet osob</Label>
              <Input
                id="manual-count"
                type="number"
                min={1}
                max={term.seats_left || undefined}
                value={partySize}
                onChange={(event) => setPartySize(event.target.value)}
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-y-2">
                <Label htmlFor="manual-phone">Telefon (nepovinné)</Label>
                <Input
                  id="manual-phone"
                  value={phone}
                  onChange={(event) => setPhone(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-y-2">
                <Label htmlFor="manual-email">E-mail (nepovinné)</Label>
                <Input
                  id="manual-email"
                  type="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </div>
            </div>
            <div className="flex flex-col gap-y-2">
              <Label htmlFor="manual-note">Poznámka</Label>
              <Textarea
                id="manual-note"
                rows={3}
                value={note}
                placeholder="zavolala v úterý, přijdou 3"
                onChange={(event) => setNote(event.target.value)}
              />
            </div>
          </div>
        </Drawer.Body>
        <Drawer.Footer>
          <Button variant="secondary" onClick={() => setOpen(false)}>
            Zavřít
          </Button>
          <Button
            variant="primary"
            isLoading={create.isPending}
            disabled={!valid}
            onClick={() => create.mutate()}
          >
            Zapsat
          </Button>
        </Drawer.Footer>
      </Drawer.Content>
    </Drawer>
  );
};

/* ------------------------------------------------------------------ */
/* Faktura                                                             */
/* ------------------------------------------------------------------ */

/**
 * „Vystavit fakturu" u zaplacené rezervace.
 *
 * Automatika vystaví doklad jen ve chvíli, kdy dorazí potvrzení platby od
 * ComGate. Platba na místě tu chvíli nikdy nemá — peníze přijdou u dveří a
 * žádná platební relace neexistuje. A u online platby může automatika
 * selhat (iDoklad nedostupný, ztracené oznámení). Tohle tlačítko je pro
 * obojí.
 *
 * Když doklad existuje, tlačítko ho přestane nabízet a místo toho ukáže
 * jeho číslo s odkazem na PDF — nabízet „vystavit" k něčemu vystavenému
 * vede k tomu, že to někdo zkusí.
 */
const InvoiceButton = ({ reservation }: { reservation: AdminReservation }) => {
  const queryClient = useQueryClient();

  const issue = useMutation({
    mutationFn: () =>
      sdk.client.fetch<{
        invoice: {
          status: string;
          invoice_number: string | null;
          pdf_url: string | null;
        };
        email_sent: boolean;
      }>(`/admin/courses/reservations/${reservation.id}/invoice`, {
        method: "POST",
      }),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ["course-terms"] });
      const cislo = result.invoice.invoice_number
        ? ` č. ${result.invoice.invoice_number}`
        : "";
      toast.success(
        result.email_sent
          ? `Faktura${cislo} vystavena a odeslána zákazníkovi.`
          : `Faktura${cislo} vystavena, ale e-mail se nepodařilo odeslat.`
      );
    },
    onError: async (error) =>
      toast.error(await errorMessage(error, "Fakturu se nepodařilo vystavit.")),
  });

  if (reservation.status === "cancelled") {
    return null;
  }

  if (reservation.idoklad_invoice_number) {
    return reservation.idoklad_pdf_url ? (
      <a
        href={reservation.idoklad_pdf_url}
        target="_blank"
        rel="noreferrer"
        className="text-ui-fg-interactive txt-small hover:underline"
      >
        Faktura {reservation.idoklad_invoice_number}
      </a>
    ) : (
      <Text size="xsmall" className="text-ui-fg-muted">
        Faktura {reservation.idoklad_invoice_number}
      </Text>
    );
  }

  /* Nezaplacená rezervace doklad nedostane — faktura na nezaplacenou službu
     by zákazníkovi tvrdila, že zaplatil. */
  if (reservation.payment_status !== "paid") {
    return null;
  }

  return (
    <Button
      size="small"
      variant="secondary"
      isLoading={issue.isPending}
      onClick={() => issue.mutate()}
    >
      Vystavit fakturu
    </Button>
  );
};

/* ------------------------------------------------------------------ */
/* Cancel prompts                                                      */
/* ------------------------------------------------------------------ */

const CancelTermPrompt = ({ term }: { term: AdminTerm }) => {
  const queryClient = useQueryClient();
  const activeWithEmail = term.reservations.filter(
    (reservation) => reservation.status !== "cancelled" && reservation.email
  ).length;
  const activeCount = term.reservations.filter(
    (reservation) => reservation.status !== "cancelled"
  ).length;
  const paidCount = term.reservations.filter(
    (reservation) =>
      reservation.status !== "cancelled" &&
      reservation.payment_method === "online" &&
      reservation.payment_status === "paid"
  ).length;

  const cancel = useMutation({
    mutationFn: () =>
      sdk.client.fetch<{
        emails_sent: number;
        paid_online: { name: string; refunded: boolean; refund_failed: boolean }[];
        reservations_without_email: string[];
        refunds: {
          refunded_count: number;
          manual_count: number;
          manual_names: string[];
        };
      }>(`/admin/courses/terms/${term.id}/cancel`, { method: "POST" }),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ["course-terms"] });
      const refunds = result.refunds ?? {
        refunded_count: 0,
        manual_count: 0,
        manual_names: [],
      };
      toast.success(
        `Termín zrušen. Odesláno ${result.emails_sent} e-mailů.` +
          (refunds.refunded_count
            ? ` ${refunds.refunded_count}× vráceny peníze automaticky na kartu.`
            : "")
      );
      if (refunds.manual_count) {
        toast.warning(
          `Automatické vrácení se nepovedlo — vraťte ručně: ${refunds.manual_names.join(", ")}`
        );
      }
      if (result.reservations_without_email.length) {
        toast.warning(
          `Bez e-mailu (obvolejte): ${result.reservations_without_email.join(", ")}`
        );
      }
    },
    onError: async (error) =>
      toast.error(await errorMessage(error, "Termín se nepodařilo zrušit")),
  });

  return (
    <ConfirmDialog
      trigger={
        <Button variant="danger" size="small">
          Zrušit termín
        </Button>
      }
      title="Zrušit celý termín?"
      description={
        activeCount
          ? `Termín má ${activeCount} ${activeCount === 1 ? "rezervaci" : activeCount < 5 ? "rezervace" : "rezervací"}. ` +
            `Všem s e-mailem (${activeWithEmail}) odejde zpráva o zrušení.` +
            (paidCount
              ? ` ${paidCount}× je zaplaceno kartou — peníze se pokusíme vrátit automaticky; pokud se to u někoho nepovede, hned se to dozvíte a vrátíte je ručně.`
              : "")
          : "Termín nemá žádné rezervace. Jen zmizí z nabídky."
      }
      confirmLabel="Zrušit termín"
      isPending={cancel.isPending}
      onConfirm={() => cancel.mutate()}
    />
  );
};

const CancelReservationPrompt = ({
  reservation,
}: {
  reservation: AdminReservation;
}) => {
  const queryClient = useQueryClient();
  const paidOnline =
    reservation.payment_method === "online" &&
    reservation.payment_status === "paid";

  const cancel = useMutation({
    mutationFn: () =>
      sdk.client.fetch<{
        customer_emailed: boolean;
        needs_manual_refund: boolean;
        refund: {
          attempted: boolean;
          refunded: boolean;
          amount: number | null;
        } | null;
      }>(`/admin/courses/reservations/${reservation.id}/cancel`, {
        method: "POST",
      }),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ["course-terms"] });
      const emailed = result.customer_emailed
        ? " Zákazník dostal e-mail o zrušení."
        : "";
      if (result.refund?.refunded) {
        toast.success(
          `Rezervace zrušena. ${
            result.refund.amount != null
              ? `${formatCzk(result.refund.amount)} se vrací`
              : "Peníze se vrací"
          } zákazníkovi zpět na kartu.${emailed}`
        );
      } else if (result.needs_manual_refund) {
        toast.warning(
          `Rezervace zrušena, ale automatické vrácení peněz se nepovedlo — částku prosím vraťte ručně (např. převodem).${emailed}`
        );
      } else {
        toast.success(`Rezervace zrušena, místa se uvolnila.${emailed}`);
      }
    },
    onError: async (error) =>
      toast.error(await errorMessage(error, "Rezervaci se nepodařilo zrušit")),
  });

  return (
    <ConfirmDialog
      trigger={
        <Button variant="transparent" size="small" className="text-ui-fg-error">
          Zrušit
        </Button>
      }
      title="Zrušit rezervaci?"
      description={
        `${reservation.name} — ${people(reservation.party_size)}. Místa se uvolní dalším zájemcům.` +
        (paidOnline
          ? " Rezervace je zaplacená kartou — peníze se pokusíme vrátit automaticky zpět na kartu. Pokud se to nepovede, hned se to dozvíte a částku vrátíte ručně."
          : "") +
        (reservation.email ? " Zákazníkovi pošleme e-mail o zrušení." : "")
      }
      confirmLabel="Zrušit rezervaci"
      isPending={cancel.isPending}
      onConfirm={() => cancel.mutate()}
    />
  );
};

/* ------------------------------------------------------------------ */
/* Term card                                                           */
/* ------------------------------------------------------------------ */

const seatsLeftLabel = (left: number): string => {
  if (left <= 0) return "plně obsazeno";
  if (left === 1) return "zbývá 1 volné místo";
  if (left < 5) return `zbývají ${left} volná místa`;
  return `zbývá ${left} volných míst`;
};

const OccupancyBar = ({ term }: { term: AdminTerm }) => {
  const ratio = term.capacity ? Math.min(1, term.seats_taken / term.capacity) : 0;
  return (
    <div>
      <div className="flex items-center justify-between gap-x-3">
        <Text size="xsmall" className="text-ui-fg-muted uppercase">
          Obsazenost
        </Text>
        <Text size="small" weight="plus">
          {term.seats_taken}/{term.capacity}{" "}
          <span
            className={
              term.seats_left <= 0
                ? "text-ui-tag-red-text font-normal"
                : "text-ui-fg-muted font-normal"
            }
          >
            · {seatsLeftLabel(term.seats_left)}
          </span>
        </Text>
      </div>
      <div className="bg-ui-bg-subtle mt-1 h-2 w-full overflow-hidden rounded-full">
        <div
          className={
            ratio >= 1
              ? "bg-ui-tag-red-icon h-full rounded-full"
              : ratio >= 0.75
                ? "bg-ui-tag-orange-icon h-full rounded-full"
                : "bg-ui-tag-green-icon h-full rounded-full"
          }
          style={{ width: `${Math.round(ratio * 100)}%` }}
        />
      </div>
    </div>
  );
};

const priceSummary = (term: AdminTerm): string => {
  /* Jen dospělý a dítě — množstevní sleva je od 13. 11. 2026 zrušená. */
  const parts = [`${formatCzk(term.price_single)}/os.`];
  const child = (term as { price_child?: number | null }).price_child;
  if (child != null && child > 0) {
    parts.push(`dítě ${formatCzk(child)}`);
  }
  return parts.join(" · ");
};

const TermCard = ({
  term,
  allTerms,
}: {
  term: AdminTerm;
  /** Every term — the Ceny and Poznámky dialogs let the edit reach beyond this one. */
  allTerms: AdminTerm[];
}) => {
  const [showReservations, setShowReservations] = useState(false);
  const [showWaitlist, setShowWaitlist] = useState(false);
  const expert = useExpertMode();
  const waitlistEntries = term.waitlist ?? [];
  const waitlistWaiting =
    term.waitlist_waiting ??
    waitlistEntries.filter((entry) => !entry.notified_at).length;
  const status = TERM_STATUS[term.status];
  const activeReservations = term.reservations.filter(
    (reservation) => reservation.status !== "cancelled"
  );
  const cancelledReservations = term.reservations.filter(
    (reservation) => reservation.status === "cancelled"
  );
  const editable = term.status !== "cancelled";

  return (
    <article className="bg-ui-bg-component shadow-elevation-card-rest flex min-w-0 flex-col gap-y-4 rounded-xl p-5">
      {/* Na telefonu tlačítka pod název — jinak karta přetékala doprava. */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Heading level="h2" className="truncate">
              {term.title}
            </Heading>
            <Badge color={status.color}>{status.label}</Badge>
          </div>
          <Text size="small" className="text-ui-fg-subtle mt-1">
            {formatPrague(term.starts_at)}
            {term.duration_minutes
              ? ` · ${formatDuration(term.duration_minutes)}`
              : ""}{" "}
            · {term.location}
          </Text>
          <Text size="small" className="text-ui-fg-subtle mt-0.5">
            {priceSummary(term)}
          </Text>
          {term.note ? (
            <Text size="xsmall" className="text-ui-fg-muted mt-1">
              {term.note}
            </Text>
          ) : null}
          {expert && <CopyId value={term.id} />}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-y-2">
          {editable ? (
            <div className="flex items-center gap-x-2">
              <TermEditorDrawer
                term={term}
                trigger={
                  <Button variant="secondary" size="small">
                    Upravit
                  </Button>
                }
              />
              {/* Prices got their own door: they are a seasonal decision, and
                  the dialog can carry one change across every term at once. */}
              <CoursePricingDrawer
                term={term}
                terms={allTerms}
                trigger={
                  <Button variant="secondary" size="small">
                    Ceny
                  </Button>
                }
              />
            </div>
          ) : null}
          {editable ? <CancelTermPrompt term={term} /> : null}
        </div>
      </div>

      <OccupancyBar term={term} />

      <div className="border-ui-border-base flex items-center justify-between border-t pt-4">
        <button
          type="button"
          className="text-ui-fg-interactive text-sm outline-none hover:underline focus-visible:underline"
          onClick={() => setShowReservations((value) => !value)}
        >
          {showReservations
            ? "Skrýt rezervace"
            : `Rezervace (${activeReservations.length}${
                cancelledReservations.length
                  ? ` + ${cancelledReservations.length} zruš.`
                  : ""
              })`}
        </button>
        {editable ? <ManualReservationDrawer term={term} /> : null}
      </div>

      {showReservations ? (
        <div className="flex flex-col gap-y-3">
          {/* The note lives here rather than in the term form on purpose: it
              is what these people will read in their reminder e-mail, so the
              place to write it is the screen where you can see who they are. */}
          <div className="flex items-center justify-between gap-2">
            <Text size="small" weight="plus" className="text-ui-fg-subtle">
              {term.note ? `Poznámka: ${term.note}` : "Bez poznámky"}
            </Text>
            {editable ? (
              <CourseNoteDrawer
                term={term}
                terms={allTerms}
                trigger={
                  <Button variant="secondary" size="small">
                    Poznámky
                  </Button>
                }
              />
            ) : null}
          </div>
          {term.reservations.length ? (
          <div className="shadow-borders-base divide-y overflow-hidden rounded-lg">
            {term.reservations.map((reservation) => (
              <div
                key={reservation.id}
                className={`grid gap-2 p-3 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto] sm:items-center ${
                  reservation.status === "cancelled" ? "opacity-60" : ""
                }`}
              >
                <div className="min-w-0">
                  <Text size="small" weight="plus" className="truncate">
                    {reservation.name}{" "}
                    <span className="text-ui-fg-muted font-normal">
                      · {people(reservation.party_size)}
                    </span>
                  </Text>
                  <Text size="xsmall" className="text-ui-fg-muted truncate">
                    {[reservation.phone, reservation.email]
                      .filter(Boolean)
                      .join(" · ") ||
                      (reservation.source === "manual"
                        ? "bez kontaktu (ruční zápis)"
                        : "bez kontaktu")}
                  </Text>
                  {reservation.note ? (
                    <Text size="xsmall" className="text-ui-fg-muted italic">
                      {reservation.note}
                    </Text>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {paymentBadge(reservation)}
                  <Text size="small">
                    {formatCzk(reservation.total_price)}{" "}
                    <span className="text-ui-fg-muted">
                      ({TIER_LABEL[reservation.pricing_tier]})
                    </span>
                    {reservation.payment_status === "paid" && 0 < (reservation.amount_due ?? 0) ? (
                      <span className="text-ui-fg-error">
                        {" "}· zbývá doplatit {formatCzk(reservation.amount_due ?? 0)}
                      </span>
                    ) : null}
                  </Text>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <InvoiceButton reservation={reservation} />
                  {reservation.status !== "cancelled" ? (
                    <CancelReservationPrompt reservation={reservation} />
                  ) : (
                    <div className="text-right">
                      <Text size="xsmall" className="text-ui-fg-muted">
                        {cancelReasonLabel(reservation)}
                      </Text>
                      {cancelledMoneyLabel(reservation) ? (
                        <Text
                          size="xsmall"
                          className={
                            reservation.refunded_at
                              ? "text-ui-fg-muted"
                              : "text-ui-fg-error"
                          }
                        >
                          {cancelledMoneyLabel(reservation)}
                        </Text>
                      ) : null}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
          ) : (
            <Text size="small" className="text-ui-fg-muted">
              Zatím žádné rezervace. Zákazníci se hlásí na webu, telefonické
              domluvy zapište tlačítkem „Zapsat rezervaci".
            </Text>
          )}
        </div>
      ) : null}

      {/* A cancelled or finished term ignores its waitlist by design —
          showing „čekají" there would promise a notification that never
          comes, so the block only renders while the term can still free
          seats. */}
      {waitlistEntries.length &&
      (term.status === "published" || term.status === "draft") ? (
        <div className="border-ui-border-base border-t pt-4">
          <button
            type="button"
            className="text-ui-fg-interactive text-sm outline-none hover:underline focus-visible:underline"
            onClick={() => setShowWaitlist((value) => !value)}
          >
            {showWaitlist
              ? "Skrýt čekající"
              : `Čekají na uvolnění místa: ${waitlistWaiting}${
                  waitlistEntries.length > waitlistWaiting
                    ? ` (+ ${waitlistEntries.length - waitlistWaiting} už dostali zprávu)`
                    : ""
                }`}
          </button>
          {showWaitlist ? (
            <div className="mt-3 flex flex-col gap-y-2">
              <Text size="xsmall" className="text-ui-fg-muted">
                Jakmile se uvolní dost míst, dostanou automaticky e-mail —
                nejdřív ti, kdo se zapsali první. Místa se jim nedrží, platí
                kdo dřív dokončí rezervaci.
              </Text>
              {waitlistEntries.map((entry) => (
                <div
                  key={entry.id}
                  className="flex flex-wrap items-baseline justify-between gap-x-3"
                >
                  <Text size="small">
                    {entry.name}{" "}
                    <span className="text-ui-fg-muted">
                      · {people(entry.party_size)}
                      {entry.email ? ` · ${entry.email}` : ""}
                    </span>
                  </Text>
                  <Text size="xsmall" className="text-ui-fg-muted">
                    {entry.notified_at
                      ? "dostali zprávu o uvolnění"
                      : "čekají"}
                  </Text>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      <RawData data={term} />
    </article>
  );
};

/* ------------------------------------------------------------------ */
/* Calendar view                                                       */
/* ------------------------------------------------------------------ */

/**
 * „Kalendář / Seznam" — the choice persists per browser, same pattern as the
 * shared view switcher. Seznam is the default: it is what she is used to.
 */
type TermTab = "upcoming" | "past" | "zadosti" | "mista";

/** V adrese může stát cokoliv, tak se to prověřuje. */
const JE_ZALOZKA_TERMINU = (co: string | null): co is TermTab =>
  co === "upcoming" || co === "past" || co === "zadosti" || co === "mista";

type TermsView = "seznam" | "kalendar";

const TERMS_VIEW_KEY = "shop-kurzy-terms-view";

/*
 * Výchozí je KALENDÁŘ.
 *
 * Kurzy jsou termíny — věc, která má datum. Seznam karet z toho dělal
 * nekonečný sloupec, ve kterém se „kdy je volno" hledalo čtením. Kalendář
 * to ukáže naráz. Seznam zůstává pro hledání a pro delší výhled; kdo si ho
 * jednou zvolí, zůstane mu.
 */
const readTermsView = (): TermsView => {
  try {
    return localStorage.getItem(TERMS_VIEW_KEY) === "seznam"
      ? "seznam"
      : "kalendar";
  } catch {
    return "kalendar";
  }
};

const TermsViewSwitch = ({
  value,
  onChange,
}: {
  value: TermsView;
  onChange: (next: TermsView) => void;
}) => (
  <div
    role="group"
    aria-label="Zobrazení termínů"
    className="border-ui-border-base bg-ui-bg-subtle flex shrink-0 items-center gap-0.5 rounded-lg border p-1"
  >
    {(
      [
        { key: "seznam", label: "Seznam" },
        { key: "kalendar", label: "Kalendář" },
      ] as const
    ).map((option) => (
      <button
        key={option.key}
        type="button"
        aria-pressed={value === option.key}
        onClick={() => onChange(option.key)}
        className={
          value === option.key
            ? "bg-ui-bg-base text-ui-fg-base shadow-elevation-card-rest rounded-md px-2.5 py-1 text-sm font-medium"
            : "text-ui-fg-subtle hover:bg-ui-bg-base-hover hover:text-ui-fg-base rounded-md px-2.5 py-1 text-sm"
        }
      >
        {option.label}
      </button>
    ))}
  </div>
);

/**
 * One term as a compact chip in a day cell — „17:00 · 3/8" plus the state in
 * a word AND a color (volno / skoro plno / plno), because color alone is not
 * information. Drafts are visually muted and say „koncept". Clicking opens
 * the very same edit drawer the list cards use.
 */
/** Most chips one day cell shows before collapsing into „+ X dalších". */
/* Velký kalendář unese víc — den s pěti termíny je výjimka, ne pravidlo. */
const MAX_DAY_CHIPS = 6;

/** Barva tečky v úzkém kalendáři — tytéž stavy jako štítek termínu. */
const termDotClass = (term: AdminTerm): string => {
  if (term.status === "draft") return "bg-ui-fg-muted";
  if (term.seats_left <= 0) return "bg-ui-tag-red-icon";
  const ratio = term.capacity ? term.seats_taken / term.capacity : 0;
  return ratio >= 0.75 ? "bg-ui-tag-orange-icon" : "bg-ui-tag-green-icon";
};

const CalendarTermChip = ({
  term,
  dayKey,
}: {
  term: AdminTerm;
  dayKey: string;
}) => {
  const time = formatPragueTime(term.starts_at);
  const isDraft = term.status === "draft";
  const ratio = term.capacity
    ? Math.min(1, term.seats_taken / term.capacity)
    : 0;
  const stateWord =
    term.seats_left <= 0 ? "plno" : ratio >= 0.75 ? "skoro plno" : "volno";
  const chipClass = isDraft
    ? "border-ui-border-strong bg-ui-bg-subtle text-ui-fg-muted border border-dashed"
    : term.seats_left <= 0
      ? "border-ui-tag-red-border bg-ui-tag-red-bg text-ui-tag-red-text border"
      : ratio >= 0.75
        ? "border-ui-tag-orange-border bg-ui-tag-orange-bg text-ui-tag-orange-text border"
        : "border-ui-tag-green-border bg-ui-tag-green-bg text-ui-tag-green-text border";
  const ariaLabel = [
    term.title,
    `${dayLabel(dayKey)} v ${time}`,
    `obsazeno ${term.seats_taken} z ${term.capacity}`,
    isDraft
      ? "koncept — zákazníci ho nevidí"
      : term.status === "finished"
        ? "už proběhl"
        : stateWord,
    "otevře úpravu termínu",
  ].join(", ");

  /*
   * Chip vede na STRÁNKU termínu, ne do vysouvacího panelu.
   *
   * Panel uměl jen údaje termínu. Všechno ostatní, co se s termínem dělá —
   * účastníci, kdo zaplatil, komu vystavit fakturu, koho zrušit, kdo čeká
   * na místo — bylo rozesypané po kartách v seznamu. Stránka to má
   * pohromadě a jde na ni poslat odkaz.
   */
  return (
    <Link
      to={`/kurzy-sprava/${term.id}`}
      aria-label={ariaLabel}
      className={`${chipClass} block w-full rounded-md px-1.5 py-1 text-left text-xs leading-tight outline-none focus-visible:ring-2 focus-visible:ring-ui-border-interactive`}
    >
      <span className="font-medium">{time}</span>
      {` · ${term.seats_taken}/${term.capacity}`}
      <span className="block truncate">
        {isDraft ? "koncept" : stateWord}
        {` · ${term.title}`}
      </span>
    </Link>
  );
};

/**
 * Czech Monday-first month grid of terms. Cancelled terms are filtered out
 * before this renders — they live in the „Proběhlé a zrušené" tab. Month
 * navigation is unbounded both ways: past months simply show past terms.
 */
const TermsCalendar = ({ terms }: { terms: AdminTerm[] }) => {
  const [month, setMonth] = useState<CalendarMonth>(() =>
    pragueMonthOf(new Date().toISOString())
  );
  const byDay = useMemo(() => groupByPragueDay(terms), [terms]);
  const weeks = buildMonthGrid(month.year, month.month);
  const todayKey = pragueDayKey(new Date().toISOString());
  const monthHasTerms = weeks
    .flat()
    .some((cell) => cell && byDay.has(cell.key));
  /*
   * Telefon (17. 11. 2026): sedm sloupců se štítky „17:00 · 0/4 · volno"
   * se na 390 px lámalo po písmenech. Úzký kalendář je jako Kalendář
   * v iPhonu — malá mřížka s tečkou u dne s termínem a pod ní seznam
   * termínů měsíce přes celou šířku.
   */
  const [box, width] = useElementWidth<HTMLDivElement>();
  const compact = width > 0 && width < 600;
  const monthDays = weeks
    .flat()
    .filter((cell): cell is NonNullable<typeof cell> => Boolean(cell && byDay.has(cell.key)));
  const sortedTerms = (key: string) =>
    (byDay.get(key) ?? [])
      .slice()
      .sort((a, b) => new Date(a.starts_at).getTime() - new Date(b.starts_at).getTime());

  return (
    <div ref={box} className="flex flex-col gap-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-x-2">
          <Button
            variant="secondary"
            size="small"
            aria-label="Předchozí měsíc"
            onClick={() => setMonth((current) => addMonths(current, -1))}
          >
            ‹
          </Button>
          <Heading level="h2" className="min-w-32 text-center" aria-live="polite">
            {monthTitle(month)}
          </Heading>
          <Button
            variant="secondary"
            size="small"
            aria-label="Další měsíc"
            onClick={() => setMonth((current) => addMonths(current, 1))}
          >
            ›
          </Button>
        </div>
        <Button
          variant="transparent"
          size="small"
          onClick={() => setMonth(pragueMonthOf(new Date().toISOString()))}
        >
          Dnes
        </Button>
      </div>

      {compact ? (
        <>
          <div className="grid grid-cols-7 gap-1">
            {CZECH_WEEKDAYS.map((weekday) => (
              <Text
                key={weekday.short}
                size="xsmall"
                weight="plus"
                className="text-ui-fg-muted text-center uppercase"
                aria-label={weekday.long}
              >
                {weekday.short}
              </Text>
            ))}
            {weeks.flat().map((cell, index) =>
              cell ? (
                <div
                  key={cell.key}
                  className={`flex min-h-11 flex-col items-center justify-start gap-1 rounded-md py-1 ${
                    cell.key === todayKey ? "bg-ui-bg-interactive text-ui-fg-on-color" : ""
                  }`}
                >
                  <Text size="small" weight={cell.key === todayKey ? "plus" : "regular"}>
                    {cell.day}
                  </Text>
                  <span className="flex gap-0.5">
                    {sortedTerms(cell.key)
                      .slice(0, 3)
                      .map((term) => (
                        <span
                          key={term.id}
                          aria-hidden
                          className={`size-1.5 rounded-full ${termDotClass(term)}`}
                        />
                      ))}
                  </span>
                </div>
              ) : (
                <div key={`pad-${index}`} aria-hidden="true" />
              )
            )}
          </div>
          {monthDays.length > 0 && (
            <div className="flex flex-col gap-y-3">
              {monthDays.map((cell) => (
                <div key={cell.key} className="flex flex-col gap-y-1.5">
                  <Text
                    size="xsmall"
                    weight="plus"
                    className={cell.key === todayKey ? "text-ui-fg-interactive" : "text-ui-fg-subtle"}
                  >
                    {dayLabel(cell.key)}
                    {cell.key === todayKey ? " · dnes" : ""}
                  </Text>
                  {sortedTerms(cell.key).map((term) => (
                    <CalendarTermChip key={term.id} term={term} dayKey={cell.key} />
                  ))}
                </div>
              ))}
            </div>
          )}
        </>
      ) : (
      <div className="grid grid-cols-7 gap-1.5">
        {CZECH_WEEKDAYS.map((weekday) => (
          <Text
            key={weekday.short}
            size="xsmall"
            weight="plus"
            className="text-ui-fg-muted px-1 text-center uppercase"
            aria-label={weekday.long}
          >
            {weekday.short}
          </Text>
        ))}
        {weeks.flat().map((cell, index) =>
          cell ? (
            <div
              key={cell.key}
              className={`min-h-36 rounded-lg border p-2 ${
                cell.key === todayKey
                  ? "border-ui-border-interactive"
                  : "border-ui-border-base"
              }`}
            >
              <Text
                size="xsmall"
                className={
                  cell.key === todayKey
                    ? "text-ui-fg-interactive font-medium"
                    : "text-ui-fg-muted"
                }
              >
                {cell.day}
                {cell.key === todayKey ? " · dnes" : ""}
              </Text>
              {byDay.has(cell.key) ? (
                <div className="mt-1 flex flex-col gap-1">
                  {(() => {
                    const dayTerms = (byDay.get(cell.key) ?? [])
                      .slice()
                      .sort(
                        (a, b) =>
                          new Date(a.starts_at).getTime() -
                          new Date(b.starts_at).getTime()
                      );
                    // An unusually crowded day must not stretch the whole
                    // week's row: show the first chips and say how many more
                    // there are — the rest is one click away in Seznam.
                    const shown =
                      dayTerms.length > MAX_DAY_CHIPS
                        ? dayTerms.slice(0, MAX_DAY_CHIPS - 1)
                        : dayTerms;
                    return (
                      <>
                        {shown.map((term) => (
                          <CalendarTermChip
                            key={term.id}
                            term={term}
                            dayKey={cell.key}
                          />
                        ))}
                        {shown.length < dayTerms.length ? (
                          <Text
                            size="xsmall"
                            className="text-ui-fg-muted px-1.5"
                          >
                            {`+ ${dayTerms.length - shown.length} ${
                              dayTerms.length - shown.length < 5
                                ? "další"
                                : "dalších"
                            } — viz Seznam`}
                          </Text>
                        ) : null}
                      </>
                    );
                  })()}
                </div>
              ) : null}
            </div>
          ) : (
            <div
              key={`pad-${index}`}
              className="min-h-36 rounded-lg"
              aria-hidden="true"
            />
          )
        )}
      </div>
      )}

      {!monthHasTerms ? (
        <Text size="small" className="text-ui-fg-muted">
          V tomto měsíci není žádný termín.
        </Text>
      ) : null}
    </div>
  );
};

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */

/** Bez diakritiky a velikosti písmen — „novakova" najde „Nováková". */
const bezDiakritiky = (value: string): string =>
  value.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/**
 * Hledání: název, místo, jméno / e-mail / telefon účastníka (i zrušené
 * rezervace — majitelka hledá člověka, ať je v jakémkoli stavu) a čekací
 * listina. Telefon se porovnává bez mezer.
 */
const termMatchesSearch = (term: AdminTerm, query: string): boolean => {
  const needle = bezDiakritiky(query.trim());
  if (!needle) return true;
  const digits = needle.replace(/[\s+]/g, "");
  const texts = [
    term.title,
    term.location,
    ...term.reservations.flatMap((r) => [r.name, r.email ?? ""]),
    ...term.waitlist.flatMap((entry) => [entry.name, entry.email ?? ""]),
  ];
  if (texts.some((value) => bezDiakritiky(value ?? "").includes(needle))) return true;
  return (
    /^\d{3,}$/.test(digits) &&
    term.reservations.some((r) => (r.phone ?? "").replace(/[\s+]/g, "").includes(digits))
  );
};

/**
 * „Kurzy v obchodě" — jediný přepínač, kterým se kurzy zavřou a zase otevřou.
 *
 * Vypnuto vymění na stránce `/kurzy` termíny a rezervační okno za tlačítko na
 * kontaktní formulář a backend odmítne novou rezervaci i žádost o místo
 * (`lib/courses-enabled`). Vypsané termíny ani hotové rezervace se nemažou —
 * po zapnutí je všechno tam, kde bylo.
 *
 * Ukládá se hned při přepnutí, bez tlačítka Uložit: je to jedna hodnota a
 * čekat u ní na druhý klik nedává smysl. Klíč dotazu je týž jako na stránce
 * Dovolená a oznámení, takže se obě obrazovky vidí navzájem.
 */
const KurzyVObchode = () => {
  const queryClient = useQueryClient();
  const { data, isPending } = useQuery<{
    settings?: { courses_enabled?: boolean };
  }>({
    queryKey: ["merchant-settings"],
    queryFn: () => sdk.client.fetch("/admin/merchant-settings"),
  });

  /* Výchozí zapnuto jako v backendu — chybějící hodnota kurzy nevypíná. */
  const zapnuto = data?.settings?.courses_enabled !== false;

  const ulozit = useMutation({
    mutationFn: (dalsi: boolean) =>
      sdk.client.fetch("/admin/merchant-settings", {
        method: "POST",
        body: { courses_enabled: dalsi },
      }),
    onSuccess: async (_odpoved, dalsi) => {
      await queryClient.invalidateQueries({ queryKey: ["merchant-settings"] });
      toast.success(
        dalsi
          ? "Kurzy se v obchodě zase nabízejí."
          : "Kurzy jsou vypnuté — zájemcům se místo termínů ukáže kontaktní formulář."
      );
    },
    onError: (error) =>
      toast.error(ceskaChyba(error, "Přepnutí se nepodařilo uložit.")),
  });

  return (
    <div className="flex items-center gap-2">
      <Label htmlFor="kurzy-v-obchode" weight="plus" className="whitespace-nowrap">
        Kurzy v obchodě
      </Label>
      <Switch
        id="kurzy-v-obchode"
        checked={zapnuto}
        disabled={isPending || ulozit.isPending}
        onCheckedChange={(dalsi) => ulozit.mutate(dalsi)}
      />
    </div>
  );
};

const KurzySpravaInner = () => {
  /* Návrat z termínu vrátí i tam, kde v seznamu byla — ne nahoru
     (měřeno 11. 11. 2026, viz lib/scroll-memory). */
  useScrollMemory("kurzy");
  /*
   * Záložka v adrese, ne v paměti.
   *
   * Přehled › „Čeká na vás" sem odkazoval s `?zalozka=mista|zadosti` a stránka
   * si ho opsala JEDNOU, při prvním vykreslení. Klik na jinou záložku se tedy
   * do adresy nepromítl a návrat z termínu začínal zase u „Nadcházející".
   * Teď je adresa jediný zdroj pravdy — odkaz z Přehledu funguje stejně jako
   * dřív a tlačítko Zpět vrací záložku samo.
   */
  const [zalozkaZAdresy, setTab] = useUrlState<TermTab>("zalozka", "upcoming");
  const tab: TermTab = JE_ZALOZKA_TERMINU(zalozkaZAdresy)
    ? zalozkaZAdresy
    : "upcoming";

  /* Žádosti o místo na plném termínu — jen počet do odznaku. */
  const { data: seatRequests } = useQuery<{ pending_count: number }>({
    queryKey: ["course-seat-requests", "count"],
    queryFn: () =>
      sdk.client.fetch(`/admin/courses/reservation-requests`, {
        query: { stav: "cekajici" },
      }),
  });
  /* Jen počet do odznaku záložky — samotnou frontu načítá až ta záložka. */
  const { data: cancelRequests } = useQuery<{ pending_count: number }>({
    queryKey: ["course-cancel-requests", "count"],
    queryFn: () =>
      sdk.client.fetch(`/admin/courses/cancellation-requests`, {
        query: { stav: "cekajici" },
      }),
  });
  const [termsView, setTermsViewState] = useState<TermsView>(readTermsView);
  const setTermsView = (next: TermsView) => {
    setTermsViewState(next);
    try {
      localStorage.setItem(TERMS_VIEW_KEY, next);
    } catch {
      // Soukromé okno apod. — volba jen nepřežije obnovení stránky.
    }
  };
  const termsQuery = useQuery<{ terms: AdminTerm[] }>({
    queryKey: ["course-terms"],
    queryFn: () => sdk.client.fetch("/admin/courses/terms"),
  });

  /* Hledání v seznamu — název, místo, jméno / e-mail / telefon účastníka.
     Všechno je už načtené, hledá se v prohlížeči. V adrese, ať se po návratu
     z termínu nemusí psát znovu; zapisuje se s `replace`, takže z psaní
     nevzniká historie. */
  const [search, setSearch] = useUrlState<string>("hledat", "");
  const hledani = search.trim();

  const { upcoming, past } = useMemo(() => {
    const now = Date.now();
    const terms = (termsQuery.data?.terms ?? []).filter((term) =>
      termMatchesSearch(term, hledani)
    );
    const upcomingTerms = terms
      .filter(
        (term) =>
          new Date(term.starts_at).getTime() > now &&
          term.status !== "cancelled" &&
          term.status !== "finished"
      )
      .sort(
        (a, b) =>
          new Date(a.starts_at).getTime() - new Date(b.starts_at).getTime()
      );
    const pastTerms = terms
      .filter((term) => !upcomingTerms.includes(term))
      .sort(
        (a, b) =>
          new Date(b.starts_at).getTime() - new Date(a.starts_at).getTime()
      );
    return { upcoming: upcomingTerms, past: pastTerms };
  }, [termsQuery.data, hledani]);

  const visible = tab === "upcoming" ? upcoming : past;

  /**
   * The calendar shows every non-cancelled term — not just the upcoming
   * ones — so paging back through months shows what already ran. Cancelled
   * terms stay out: they live in the „Proběhlé a zrušené" tab.
   */
  const calendarTerms = useMemo(
    () =>
      (termsQuery.data?.terms ?? []).filter(
        (term) => term.status !== "cancelled"
      ),
    [termsQuery.data]
  );

  // Při hledání vždy seznam — kalendář by výsledky nepoznal.
  const showCalendar = tab === "upcoming" && termsView === "kalendar" && !hledani;

  /** Day key → how many terms already stand there, for the picker's dots. */
  const termCounts = useMemo(
    () =>
      new Map(
        Array.from(groupByPragueDay(calendarTerms).entries()).map(
          ([key, list]) => [key, list.length]
        )
      ),
    [calendarTerms]
  );

  /** Every non-cancelled term — the scope pickers reason over all of them. */
  const allTerms = termsQuery.data?.terms ?? [];

  return (
    <Container className="divide-y p-0">
      <header className="flex flex-col gap-4 px-6 py-5 md:flex-row md:items-end md:justify-between">
        <div>
          <span className="inline-flex items-center gap-1">
            <Heading>Kurzy</Heading>
            <NavodTip tema="kurzy.novy-termin" />
          </span>
          <Text size="small" className="text-ui-fg-subtle mt-1 max-w-2xl">
            Termíny kurzů a rezervace míst — kdo přijde, kolik zaplatí a kolik
            míst ještě zbývá. Vypsaný termín se hned ukáže na webu v sekci
            Kurzy; koho domluvíte po telefonu, zapište tlačítkem „Zapsat
            rezervaci" u termínu.
          </Text>
        </div>
        <div className="flex items-center gap-4">
          <KurzyVObchode />
          <ExpertToggle />
          <CourseTermWizard
            termCounts={termCounts}
            trigger={<Button variant="primary">Nový termín</Button>}
          />
        </div>
      </header>

      <SubTabs
        tabs={[
          { key: "upcoming", label: "Nadcházející", count: upcoming.length },
          { key: "past", label: "Proběhlé a zrušené", count: past.length },
          {
            key: "mista",
            label: "Žádosti o místo",
            count: seatRequests?.pending_count || undefined,
          },
          {
            key: "zadosti",
            label: "Žádosti o zrušení",
            count: cancelRequests?.pending_count || undefined,
          },
        ]}
        active={tab}
        onSelect={(key) => setTab(key as TermTab)}
      />

      {tab === "zadosti" && <CancellationRequests />}
      {tab === "mista" && <SeatRequests />}

      {tab !== "zadosti" && tab !== "mista" && (
      <div className="px-6 py-6">
        {!termsQuery.isError && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="w-full sm:w-96">
              <Input
                type="search"
                size="small"
                value={search}
                placeholder="Hledat kurz nebo účastníka (jméno, e-mail, telefon)"
                aria-label="Hledat kurz nebo účastníka"
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            {tab === "upcoming" && (
              <TermsViewSwitch value={termsView} onChange={setTermsView} />
            )}
          </div>
        )}

        {termsQuery.isLoading && (
          <div className="grid gap-4 lg:grid-cols-2">
            {Array.from({ length: 4 }).map((_, index) => (
              <Skeleton key={index} className="h-52 rounded-xl" />
            ))}
          </div>
        )}

        {termsQuery.isError && (
          <div className="border-ui-border-error flex min-h-40 flex-col items-center justify-center rounded-lg border px-6 text-center">
            <Heading level="h2">Termíny se nepodařilo načíst</Heading>
            <Text size="small" className="text-ui-fg-error mt-1">
              Obnovte stránku a zkuste to znovu.
            </Text>
          </div>
        )}

        {!termsQuery.isLoading && !termsQuery.isError && showCalendar && (
          <TermsCalendar terms={calendarTerms} />
        )}

        {!termsQuery.isLoading &&
          !termsQuery.isError &&
          !showCalendar &&
          !visible.length && (
          <EmptyState
            title={
              hledani
                ? "Nic nenalezeno"
                : tab === "upcoming"
                ? "Žádné nadcházející termíny"
                : "Zatím nic neproběhlo"
            }
            description={
              hledani
                ? `Žádný termín ani účastník neodpovídá „${hledani}“. Zkuste to i v druhé záložce.`
                : tab === "upcoming"
                ? "Vypište termín a zákazníci si ho hned mohou rezervovat na webu v sekci Kurzy."
                : "Sem se přesunou termíny, které už proběhly nebo byly zrušeny."
            }
            action={
              tab === "upcoming" && !hledani ? (
                <CourseTermWizard
                  termCounts={termCounts}
                  trigger={<Button variant="primary">Nový termín</Button>}
                />
              ) : undefined
            }
          />
        )}

        {!termsQuery.isLoading &&
          !termsQuery.isError &&
          !showCalendar &&
          visible.length > 0 && (
          <div className="grid gap-4 xl:grid-cols-2">
            {visible.map((term) => (
              <TermCard key={term.id} term={term} allTerms={allTerms} />
            ))}
          </div>
        )}
      </div>
      )}
    </Container>
  );
};

/* ------------------------------------------------------------------ */
/* Žádosti o zrušení                                                   */
/* ------------------------------------------------------------------ */

type CancelRequestRow = AdminReservation & {
  term: { id: string; title: string; starts_at: string; location: string };
};

/**
 * Fronta žádostí o zrušení.
 *
 * Zákazník ji podá, když chce zrušit později než 24 hodin před začátkem —
 * dřív se mu na tom místě jen napsalo „zavolejte mi" a nikde o tom nezůstal
 * záznam. Storno podmínky počítají s tím, že se to posoudí individuálně;
 * tohle je to posouzení, zapsané.
 *
 * Schválit jde **s vrácením peněz i bez něj** — pozdní zrušení nemusí
 * znamenat plnou vratku a majitelka na to má mít páku, aniž by musela
 * odmítnout celé zrušení.
 */
const CancelRequestCard = ({ request }: { request: CancelRequestRow }) => {
  const queryClient = useQueryClient();
  const [note, setNote] = useState("");

  const decide = useMutation({
    mutationFn: (body: { decision: "approve" | "deny"; refund?: boolean }) =>
      sdk.client.fetch<{
        decision: string;
        refund?: { refunded: boolean; amount: number | null };
        needs_manual_refund?: boolean;
        customer_emailed?: boolean;
      }>(`/admin/courses/reservations/${request.id}/cancel-request`, {
        method: "POST",
        body: { ...body, note },
      }),
    onSuccess: async (result) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["course-cancel-requests"] }),
        queryClient.invalidateQueries({ queryKey: ["course-terms"] }),
      ]);
      if (result.decision === "denied") {
        toast.success(
          "Žádost zamítnuta. Zákazníkovi dejte prosím vědět sami — zamítnutí je rozhovor, ne automat."
        );
        return;
      }
      if (result.refund?.refunded) {
        toast.success(
          `Zrušeno a ${
            result.refund.amount != null ? formatCzk(result.refund.amount) : "peníze"
          } se vrací na kartu.${result.customer_emailed ? " Zákazník dostal e-mail." : ""}`
        );
      } else if (result.needs_manual_refund) {
        toast.warning(
          "Zrušeno, ale automatické vrácení se nepovedlo — vraťte peníze ručně."
        );
      } else {
        toast.success(
          `Zrušeno bez vrácení peněz.${result.customer_emailed ? " Zákazník dostal e-mail." : ""}`
        );
      }
    },
    onError: async (error) =>
      toast.error(await errorMessage(error, "Rozhodnutí se nepodařilo uložit.")),
  });

  const zaplaceno = request.payment_status === "paid";
  const kartou = zaplaceno && request.payment_method === "online";

  return (
    <div className="border-ui-border-base rounded-xl border p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Text size="small" weight="plus">
            {request.name}
            <span className="text-ui-fg-muted font-normal">
              {" · "}
              {people(request.party_size)}
            </span>
          </Text>
          <Text size="xsmall" className="text-ui-fg-muted">
            {request.term.title} · {dayLabel(pragueDayKey(request.term.starts_at))} v {formatPragueTime(request.term.starts_at)}
          </Text>
          <Text size="xsmall" className="text-ui-fg-muted">
            {[request.phone, request.email].filter(Boolean).join(" · ") ||
              "bez kontaktu"}
          </Text>
        </div>
        <div className="flex flex-col items-end gap-1">
          {paymentBadge(request)}
          <Text size="small" className="tabular-nums">
            {formatCzk(request.total_price)}
          </Text>
        </div>
      </div>

      <div className="bg-ui-bg-subtle mt-3 rounded-lg px-3 py-2">
        <Text size="xsmall" weight="plus" className="text-ui-fg-muted uppercase">
          Důvod zákazníka
        </Text>
        <Text size="small" className="mt-0.5">
          {request.cancel_request_note || "Neuvedl žádný."}
        </Text>
      </div>

      {request.cancel_request_status === "pending" ? (
        <div className="mt-3 flex flex-col gap-2">
          <Input
            size="small"
            placeholder="Poznámka k rozhodnutí (u zamítnutí povinná — zákazník ji uvidí)"
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="small"
              isLoading={decide.isPending}
              onClick={() => decide.mutate({ decision: "approve", refund: true })}
            >
              {kartou ? "Zrušit a vrátit peníze" : "Zrušit rezervaci"}
            </Button>
            {kartou && (
              <Button
                size="small"
                variant="secondary"
                isLoading={decide.isPending}
                onClick={() =>
                  decide.mutate({ decision: "approve", refund: false })
                }
              >
                Zrušit bez vrácení
              </Button>
            )}
            <Button
              size="small"
              variant="transparent"
              disabled={decide.isPending || !note.trim()}
              title={note.trim() ? undefined : "Napište prosím důvod zamítnutí."}
              onClick={() => decide.mutate({ decision: "deny" })}
            >
              Zamítnout
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-3">
          <Badge
            size="2xsmall"
            color={request.cancel_request_status === "approved" ? "green" : "grey"}
          >
            {request.cancel_request_status === "approved"
              ? "Schváleno"
              : "Zamítnuto"}
          </Badge>
          {request.cancel_decision_note ? (
            <Text size="xsmall" className="text-ui-fg-muted mt-1">
              {request.cancel_decision_note}
            </Text>
          ) : null}
        </div>
      )}
    </div>
  );
};

const CancellationRequests = () => {
  const [vse, setVse] = useState(false);
  const { data, isLoading } = useQuery<{
    requests: CancelRequestRow[];
    pending_count: number;
  }>({
    queryKey: ["course-cancel-requests", vse],
    queryFn: () =>
      sdk.client.fetch(`/admin/courses/cancellation-requests`, {
        query: { stav: vse ? "vse" : "cekajici" },
      }),
  });

  const rows = data?.requests ?? [];

  return (
    <div className="flex flex-col gap-4 px-6 py-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Text size="small" className="text-ui-fg-subtle max-w-2xl">
          Když chce zákazník zrušit později než 24 hodin před začátkem, nezruší
          se to samo — přijde sem. Schválit jde s vrácením peněz i bez něj.
        </Text>
        <Button size="small" variant="secondary" onClick={() => setVse(!vse)}>
          {vse ? "Jen čekající" : "Zobrazit i vyřízené"}
        </Button>
      </div>

      {isLoading && <Skeleton className="h-40 rounded-xl" />}

      {!isLoading && rows.length === 0 && (
        <EmptyState
          title={vse ? "Žádné žádosti" : "Nic nečeká na rozhodnutí"}
          description="Zrušení dřív než 24 hodin před začátkem si zákazníci odbaví sami; sem chodí jen ta pozdní."
        />
      )}

      {!isLoading && rows.length > 0 && (
        <div className="grid gap-4 xl:grid-cols-2">
          {rows.map((request) => (
            <CancelRequestCard key={request.id} request={request} />
          ))}
        </div>
      )}
    </div>
  );
};

/* ------------------------------------------------------------------ */
/* Žádosti o místo na plně obsazeném termínu                           */
/* ------------------------------------------------------------------ */

type SeatRequestRow = {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  party_size: number;
  note: string | null;
  status: "waiting" | "approved" | "denied";
  decided_at: string | null;
  decision_note: string | null;
  reservation_id: string | null;
  created_at: string;
  term: AdminTerm;
};

const SeatRequestCard = ({ request }: { request: SeatRequestRow }) => {
  const queryClient = useQueryClient();
  const [note, setNote] = useState("");
  const decide = useMutation({
    mutationFn: (action: "approve" | "deny") =>
      sdk.client.fetch(`/admin/courses/reservation-requests/${request.id}`, {
        method: "POST",
        body: { action, note: note.trim() || undefined },
      }),
    onSuccess: (_result, action) => {
      queryClient.invalidateQueries({ queryKey: ["course-seat-requests"] });
      queryClient.invalidateQueries({ queryKey: ["course-terms"] });
      toast.success(
        action === "approve"
          ? "Výjimka schválena — zákazník dostal e-mail s odkazem, kde si vybere platbu."
          : "Žádost zamítnuta — zákazník dostal omluvný e-mail."
      );
    },
    onError: async (error) =>
      toast.error(await errorMessage(error, "Rozhodnutí se nepodařilo uložit.")),
  });

  const volno = Math.max(0, request.term.capacity - request.term.seats_taken);

  return (
    <div className="border-ui-border-base rounded-xl border p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Text size="small" weight="plus">
            {request.name}
            <span className="text-ui-fg-muted font-normal">
              {" · "}
              {people(request.party_size)}
            </span>
          </Text>
          <Text size="xsmall" className="text-ui-fg-muted">
            {request.term.title} · {dayLabel(pragueDayKey(request.term.starts_at))} v{" "}
            {formatPragueTime(request.term.starts_at)}
          </Text>
          <Text size="xsmall" className="text-ui-fg-muted">
            Obsazeno {request.term.seats_taken} z {request.term.capacity}
            {volno > 0 ? ` · volno ${volno}` : " · plno"}
          </Text>
        </div>
        <div className="flex flex-col items-end gap-1">
          {request.phone ? (
            <a
              href={`tel:${request.phone.replace(/\s/g, "")}`}
              className="txt-compact-small-plus text-ui-fg-interactive"
            >
              Zavolat {request.phone}
            </a>
          ) : null}
          <Text size="xsmall" className="text-ui-fg-muted">
            {request.email}
          </Text>
        </div>
      </div>

      {request.note ? (
        <div className="bg-ui-bg-subtle mt-3 rounded-lg px-3 py-2">
          <Text size="xsmall" weight="plus" className="text-ui-fg-muted uppercase">
            Vzkaz zákazníka
          </Text>
          <Text size="small" className="mt-0.5">
            {request.note}
          </Text>
        </div>
      ) : null}

      {request.status === "waiting" ? (
        <div className="mt-3 flex flex-col gap-2">
          <Input
            size="small"
            placeholder="Vzkaz zákazníkovi (nepovinné — přijde v e-mailu)"
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button size="small" isLoading={decide.isPending} onClick={() => decide.mutate("approve")}>
              Schválit výjimku
            </Button>
            <Button
              size="small"
              variant="transparent"
              isLoading={decide.isPending}
              onClick={() => decide.mutate("deny")}
            >
              Zamítnout
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Badge size="2xsmall" color={request.status === "approved" ? "green" : "grey"}>
            {request.status === "approved" ? "Schváleno — čeká na potvrzení zákazníkem" : "Zamítnuto"}
          </Badge>
          {request.decision_note ? (
            <Text size="xsmall" className="text-ui-fg-muted">
              {request.decision_note}
            </Text>
          ) : null}
        </div>
      )}
    </div>
  );
};

const SeatRequests = () => {
  const [vse, setVse] = useState(false);
  const { data, isLoading } = useQuery<{ requests: SeatRequestRow[]; pending_count: number }>({
    queryKey: ["course-seat-requests", vse],
    queryFn: () =>
      sdk.client.fetch(`/admin/courses/reservation-requests`, {
        query: { stav: vse ? "vse" : "cekajici" },
      }),
  });
  const rows = data?.requests ?? [];

  return (
    <div className="flex flex-col gap-4 px-6 py-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Text size="small" className="text-ui-fg-subtle max-w-2xl">
          Když je termín plně obsazený, zákazník pošle žádost o místo — nic neplatí. Můžete mu
          zavolat, schválit výjimku nad kapacitu (dostane e-mail a v rezervaci si vybere platbu
          kartou nebo na místě), nebo žádost zamítnout s omluvou.
        </Text>
        <Button size="small" variant="secondary" onClick={() => setVse(!vse)}>
          {vse ? "Jen čekající" : "Zobrazit i vyřízené"}
        </Button>
      </div>

      {isLoading && <Skeleton className="h-40 rounded-xl" />}

      {!isLoading && rows.length === 0 && (
        <EmptyState
          title={vse ? "Žádné žádosti" : "Nic nečeká na rozhodnutí"}
          description="Žádosti chodí jen z plně obsazených termínů."
        />
      )}

      {!isLoading && rows.length > 0 && (
        <div className="grid gap-4 xl:grid-cols-2">
          {rows.map((request) => (
            <SeatRequestCard key={request.id} request={request} />
          ))}
        </div>
      )}
    </div>
  );
};

const KurzySpravaPage = () => (
  <QueryClientProvider client={queryClient}>
    <KurzySpravaInner />
  </QueryClientProvider>
);

export const config = defineRouteConfig({
  label: "Kurzy",
  icon: AcademicCap,
  rank: 40,
});

export default KurzySpravaPage;
