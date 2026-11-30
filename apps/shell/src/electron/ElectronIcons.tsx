import type { Component } from "solid-js";

export const CalendarSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 14}
    height={props.size ?? 14}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <rect x="2.2" y="3.2" width="11.6" height="10.6" rx="2.2" />
    <path d="M5.2 2v2.4M10.8 2v2.4M2.4 6.6h11.2" />
  </svg>
);

export const NoteSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 14}
    height={props.size ?? 14}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M4 2.2h5.2l3.6 3.6v8a1.4 1.4 0 0 1-1.4 1.4H4a1.4 1.4 0 0 1-1.4-1.4V3.6A1.4 1.4 0 0 1 4 2.2z" />
    <path d="M9.2 2.2v3.6h3.6M5.2 9h5.6M5.2 11.6h3.8" />
  </svg>
);

export const NotePlusSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 14}
    height={props.size ?? 14}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M9.4 2.2H4a1.4 1.4 0 0 0-1.4 1.4v9.2A1.4 1.4 0 0 0 4 14.2h7.6a1.4 1.4 0 0 0 1.4-1.4V7.6" />
    <path d="M12.2 2.2v4M10.2 4.2h4" />
  </svg>
);

export const FolderSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 14}
    height={props.size ?? 14}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M2 4.4A1.4 1.4 0 0 1 3.4 3h2.9l1.3 1.5h5a1.4 1.4 0 0 1 1.4 1.4v6.5a1.4 1.4 0 0 1-1.4 1.4H3.4A1.4 1.4 0 0 1 2 12.4V4.4z" />
  </svg>
);

export const FolderPlusSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 14}
    height={props.size ?? 14}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M2 4.4A1.4 1.4 0 0 1 3.4 3h2.8l1.2 1.4h5.2a1.4 1.4 0 0 1 1.4 1.4v6.6a1.4 1.4 0 0 1-1.4 1.4H3.4A1.4 1.4 0 0 1 2 12.4V4.4z" />
    <path d="M8 7.5v3.4M6.3 9.2h3.4" />
  </svg>
);

export const GraphSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 14}
    height={props.size ?? 14}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <circle cx="8" cy="3.5" r="1.5" />
    <circle cx="3.5" cy="11.8" r="1.5" />
    <circle cx="12.5" cy="11.8" r="1.5" />
    <path d="M7.1 4.8L4.3 10.5M8.9 4.8l2.8 5.7M5 11.8h6" />
  </svg>
);

export const CanvasSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 14}
    height={props.size ?? 14}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <rect x="2.2" y="2.4" width="5" height="4.4" rx="1" />
    <rect x="8.8" y="9.2" width="5" height="4.4" rx="1" />
    <path d="M7.2 4.6h2.2a1.6 1.6 0 0 1 1.6 1.6v3" />
  </svg>
);

export const PenSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 14}
    height={props.size ?? 14}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M11.3 2.3l2.4 2.4-7.8 7.8-3.1.7.7-3.1 7.8-7.8z" />
    <path d="M9.6 4l2.4 2.4" />
  </svg>
);

export const StarSvg: Component<{ size?: number; filled?: boolean }> = (props) => (
  <svg
    width={props.size ?? 13}
    height={props.size ?? 13}
    viewBox="0 0 16 16"
    fill={props.filled ? "currentColor" : "none"}
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M8 2l1.85 3.75 4.15.6-3 2.92.71 4.13L8 11.45 4.29 13.4 5 9.27 2 6.35l4.15-.6L8 2z" />
  </svg>
);

export const SettingsSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 14}
    height={props.size ?? 14}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 1.9v1.5M8 12.6v1.5M1.9 8h1.5M12.6 8h1.5M3.7 3.7l1.1 1.1M11.2 11.2l1.1 1.1M12.3 3.7l-1.1 1.1M4.8 11.2l-1.1 1.1" />
  </svg>
);

export const MoreSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 14}
    height={props.size ?? 14}
    viewBox="0 0 16 16"
    fill="currentColor"
    aria-hidden="true"
  >
    <circle cx="3.5" cy="8" r="1.2" />
    <circle cx="8" cy="8" r="1.2" />
    <circle cx="12.5" cy="8" r="1.2" />
  </svg>
);

export const ChevronSvg: Component<{ size?: number; open?: boolean }> = (props) => (
  <svg
    width={props.size ?? 11}
    height={props.size ?? 11}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    style={{
      transform: props.open ? "rotate(90deg)" : "rotate(0deg)",
      transition: "transform 120ms ease",
    }}
  >
    <path d="M6 4l4 4-4 4" />
  </svg>
);

export const VaultSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 13}
    height={props.size ?? 13}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <rect x="2.2" y="2.6" width="11.6" height="10.8" rx="2.4" />
    <circle cx="8" cy="8" r="2.1" />
  </svg>
);

export const PlusSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 13}
    height={props.size ?? 13}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M8 3v10M3 8h10" />
  </svg>
);

export const CloseSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 11}
    height={props.size ?? 11}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M4 4l8 8M12 4l-8 8" />
  </svg>
);

export const SearchSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 13}
    height={props.size ?? 13}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <circle cx="7.2" cy="7.2" r="4.4" />
    <path d="M10.5 10.5l3 3" />
  </svg>
);

export const HomeSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 14}
    height={props.size ?? 14}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M2.5 7.4L8 2.6l5.5 4.8v5.5a1.2 1.2 0 0 1-1.2 1.2H3.7a1.2 1.2 0 0 1-1.2-1.2V7.4z" />
  </svg>
);

export const SplitSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 14}
    height={props.size ?? 14}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <rect x="2" y="2.6" width="12" height="10.8" rx="2" />
    <path d="M8 2.6v10.8" />
  </svg>
);

export const InspectorSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 14}
    height={props.size ?? 14}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <rect x="2" y="2.6" width="12" height="10.8" rx="2" />
    <path d="M10.2 2.6v10.8" />
  </svg>
);

export const SortSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 13}
    height={props.size ?? 13}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M5 3v10M5 3L3 5M5 3l2 2M11 13V3M11 13l-2-2M11 13l2-2" />
  </svg>
);

export const ArrowLeftSvg: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 13}
    height={props.size ?? 13}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M13 8H3M3 8l4-4M3 8l4 4" />
  </svg>
);
