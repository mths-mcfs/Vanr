import type { DeskPlatform, DeskProvider } from "@vanr/contract";

export const PROVIDERS_BY_PLATFORM: Record<DeskPlatform, readonly DeskProvider[]> = {
  whatsapp: ["uazapi", "zapi", "whatsapp_cloud"],
  instagram: ["instagram_meta"],
  facebook: ["messenger_meta"],
  email: ["email_imap"],
  plugin: ["plugin_adapter"],
};

export function PlatformIcon({ platform }: { platform: DeskPlatform }) {
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      {platform === "whatsapp" && (
        <>
          <path
            d="M8 1.75a6.25 6.25 0 0 0-5.4 9.38l-.85 3.12 3.2-.84A6.25 6.25 0 1 0 8 1.75Z"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
          <path
            d="M6.1 5.4c-.18-.4-.37-.4-.55-.41h-.47c-.17 0-.44.06-.67.31-.23.25-.87.85-.87 2.07s.89 2.4 1.01 2.57c.13.17 1.72 2.75 4.25 3.74 2.1.83 2.53.66 2.99.62.45-.04 1.47-.6 1.67-1.18.21-.58.21-1.08.15-1.18-.06-.1-.23-.17-.48-.29-.25-.12-1.47-.72-1.7-.8-.22-.09-.39-.13-.55.12-.17.25-.64.8-.79.97-.14.17-.29.19-.54.06-.25-.12-1.05-.39-2-1.24-.74-.66-1.24-1.48-1.39-1.73-.14-.25-.01-.38.11-.5.11-.11.25-.29.37-.44.13-.14.17-.25.25-.41.08-.17.04-.31-.02-.44-.06-.12-.54-1.34-.76-1.83Z"
            fill="currentColor"
          />
        </>
      )}
      {platform === "instagram" && (
        <>
          <rect
            x="2.25"
            y="2.25"
            width="11.5"
            height="11.5"
            rx="3.2"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <circle cx="8" cy="8" r="2.6" stroke="currentColor" strokeWidth="1.4" />
          <circle cx="11.35" cy="4.65" r="0.85" fill="currentColor" />
        </>
      )}
      {platform === "facebook" && (
        <>
          <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M9.15 14V8.8h1.75l.26-2H9.15V5.52c0-.58.16-.97.99-.97h1.06V2.76a14 14 0 0 0-1.54-.08c-1.53 0-2.57.93-2.57 2.64V6.8H5.36v2h1.73V14h2.06Z"
            fill="currentColor"
          />
        </>
      )}
      {platform === "email" && (
        <>
          <rect
            x="1.75"
            y="3.25"
            width="12.5"
            height="9.5"
            rx="1.75"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <path
            d="M2.5 4.25 8 8.5l5.5-4.25"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}
      {platform === "plugin" && (
        <path
          d="M6.2 2.25a1.55 1.55 0 0 1 3.1 0v.95h2.2a1.25 1.25 0 0 1 1.25 1.25v2.2h.95a1.55 1.55 0 0 1 0 3.1h-.95v2.75a1.25 1.25 0 0 1-1.25 1.25H4.5a1.25 1.25 0 0 1-1.25-1.25V9.75h.95a1.55 1.55 0 0 0 0-3.1h-.95v-2.2A1.25 1.25 0 0 1 4.5 3.2h1.7v-.95Z"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}
