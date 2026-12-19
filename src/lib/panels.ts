import { createHash } from "node:crypto";
import { type APIActionRowComponent, type APIButtonComponent, type APIEmbed, ButtonStyle, ComponentType } from "discord.js";
import { CONFIG_KEYS, REGISTRY_BY_KEY } from "./config";
import { ACCENT } from "./embeds";

// The bot's panels: the ticket and captcha panels (an embed and the one button members press) and the
// honeypot's warning (a yellow embed). The panel commands and a spec's panel posts all build them here,
// so they match.
export type PanelKind = "ticket" | "verify" | "honeypot";

type PanelButtonStyle = ButtonStyle.Primary | ButtonStyle.Secondary | ButtonStyle.Success | ButtonStyle.Danger;
interface PanelButton {
  label: string;
  customId: string;
  style?: PanelButtonStyle;
}

interface Panel {
  title?: string;
  color?: number;
  buttons?: PanelButton[];
  setting: string;
}

export const PANELS: Record<PanelKind, Panel> = {
  ticket: {
    title: "Support",
    color: ACCENT,
    buttons: [
      { label: "Search docs", customId: "docs_search", style: ButtonStyle.Primary },
      { label: "Open Ticket", customId: "ticket_open", style: ButtonStyle.Success },
    ],
    setting: CONFIG_KEYS.ticketPanelText,
  },
  verify: { title: "Server Verification", color: ACCENT, buttons: [{ label: "Verify", customId: "verify_start", style: ButtonStyle.Success }], setting: CONFIG_KEYS.verificationPanelText },
  honeypot: { color: 0xf1c40f, setting: CONFIG_KEYS.honeypotPanelText },
};

export function panelMessage(kind: PanelKind, text: string): { embeds: APIEmbed[]; components: APIActionRowComponent<APIButtonComponent>[] } {
  const p = PANELS[kind];
  const embed: APIEmbed = { description: text };
  if (p.title) embed.title = p.title;
  if (p.color !== undefined) embed.color = p.color;
  const components: APIActionRowComponent<APIButtonComponent>[] = p.buttons?.length
    ? [
        {
          type: ComponentType.ActionRow,
          components: p.buttons.map((b) => ({
            type: ComponentType.Button,
            style: b.style ?? ButtonStyle.Success,
            custom_id: b.customId,
            label: b.label,
          })),
        },
      ]
    : [];
  return { embeds: [embed], components };
}

// Whether a message of the bot's is this panel: by its button, or for the honeypot by its colour.
export function isPanel(kind: PanelKind, m: { embeds?: { color?: number }[]; components?: { components?: { custom_id?: string }[] }[] }): boolean {
  const p = PANELS[kind];
  if (p.buttons?.length) {
    const ids = new Set(p.buttons.map((b) => b.customId));
    return !!m.components?.some((row) => row.components?.some((c) => c.custom_id && ids.has(c.custom_id)));
  }
  return !m.components?.length && m.embeds?.[0]?.color === p.color;
}

// The text a panel shows: the spec's setting, else the stored one, else the default.
export function panelText(kind: PanelKind, fromSpec: unknown, stored: unknown): string {
  for (const v of [fromSpec, stored]) if (typeof v === "string" && v !== "") return v;
  return String(REGISTRY_BY_KEY.get(PANELS[kind].setting)?.default ?? "");
}

export function panelHash(kind: PanelKind, text: string): string {
  return createHash("sha256").update(JSON.stringify(panelMessage(kind, text).components)).digest("hex");
}
