import type { SVGProps } from "react";

/**
 * Drawn on a 24px grid with a 2px stroke in currentColor. Never substitute a
 * Unicode glyph, an emoji or a pixel icon: the only pixels are the game's sprites.
 */
export type DrawnIcon = (props: IconProps) => React.JSX.Element;

/** `size` is in pixels; without it an icon is as tall as the text it stands in. */
type IconProps = Omit<SVGProps<SVGSVGElement>, "height" | "width"> & { size?: number };

type StrokeAttributes = Pick<
  SVGProps<SVGSVGElement>,
  "fill" | "stroke" | "strokeWidth" | "strokeLinecap" | "strokeLinejoin" | "strokeDasharray"
>;

function drawn(name: string, art: React.JSX.Element, attributes?: StrokeAttributes): DrawnIcon {
  function DrawnIconComponent({ size, ...props }: IconProps) {
    return (
      <svg
        aria-hidden="true"
        fill="none"
        focusable="false"
        height={size ?? "1em"}
        stroke="currentColor"
        strokeWidth="2"
        viewBox="0 0 24 24"
        width={size ?? "1em"}
        xmlns="http://www.w3.org/2000/svg"
        {...attributes}
        {...props}
      >
        {art}
      </svg>
    );
  }
  DrawnIconComponent.displayName = name;
  return DrawnIconComponent;
}

export const IconPlay = drawn(
  "IconPlay",
  <path d="M14.5 17.5 3 6V3h3l11.5 11.5M13 19l6-6M16 16l4 4M19 21l2-2M14.5 6.5 18 3h3v3l-3.5 3.5M5 14l4 4M7 17l-3 3M3 19l2 2" />,
  { strokeLinecap: "round", strokeLinejoin: "round" },
);

/** The matches on the go: three tables. */
export const IconGames = drawn("IconGames", <path d="M4 5h16v5H4zM4 14h7v5H4zM15 14h5v5h-5z" />);

/** Two fronts meeting. */
export const IconChallenge = drawn(
  "IconChallenge",
  <path d="M4 5h6v5H7v4h3v5H4zM20 5h-4v5h-3v4h3v5h4z" />,
);

export const IconMap = drawn(
  "IconMap",
  <>
    <path d="M3 6.5 9 4l6 2.5L21 4v13.5L15 20l-6-2.5L3 20z" />
    <path d="M9 4v13.5M15 6.5V20" />
  </>,
  { strokeLinejoin: "round" },
);

export const IconReplay = drawn(
  "IconReplay",
  <>
    <path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1L3.5 8.5" />
    <path d="M3.5 3.5v5h5M12 7.5V12l3 2" />
  </>,
  { strokeLinecap: "round", strokeLinejoin: "round" },
);

export const IconPlus = drawn("IconPlus", <path d="M12 5v14M5 12h14" />, {
  strokeWidth: "2.2",
  strokeLinecap: "round",
});

export const IconCalculator = drawn(
  "IconCalculator",
  <>
    <rect x="5" y="2.5" width="14" height="19" rx="2" />
    <path d="M8.5 6.5h7M8.5 11h.01M12 11h.01M15.5 11h.01M8.5 14.5h.01M12 14.5h.01M15.5 14.5v3M8.5 18h.01M12 18h.01" />
  </>,
  { strokeLinecap: "round", strokeLinejoin: "round" },
);

export const IconFullScreen = drawn(
  "IconFullScreen",
  <path d="M8 3.5H3.5V8M16 3.5h4.5V8M8 20.5H3.5V16M16 20.5h4.5V16" />,
  { strokeLinecap: "round", strokeLinejoin: "round" },
);

export const IconMore = drawn(
  "IconMore",
  <>
    <circle cx="5" cy="12" r="2" />
    <circle cx="12" cy="12" r="2" />
    <circle cx="19" cy="12" r="2" />
  </>,
  { fill: "currentColor", stroke: "none" },
);

export const IconBack = drawn("IconBack", <path d="M15 5 8 12l7 7" />, {
  strokeWidth: "2.2",
  strokeLinecap: "round",
  strokeLinejoin: "round",
});

export const IconNext = drawn("IconNext", <path d="m9 5 7 7-7 7" />, {
  strokeWidth: "2.2",
  strokeLinecap: "round",
  strokeLinejoin: "round",
});

export const IconChevronDown = drawn("IconChevronDown", <path d="m6 9 6 6 6-6" />, {
  strokeWidth: "2.2",
  strokeLinecap: "round",
  strokeLinejoin: "round",
});

export const IconFirst = drawn("IconFirst", <path d="M6 5v14M18 5l-8 7 8 7" />, {
  strokeWidth: "2.2",
  strokeLinecap: "round",
  strokeLinejoin: "round",
});

export const IconLast = drawn("IconLast", <path d="M18 5v14M6 5l8 7-8 7" />, {
  strokeWidth: "2.2",
  strokeLinecap: "round",
  strokeLinejoin: "round",
});

export const IconTurnBack = drawn("IconTurnBack", <path d="m12 5-7 7 7 7M20 5l-7 7 7 7" />, {
  strokeWidth: "2.2",
  strokeLinecap: "round",
  strokeLinejoin: "round",
});

export const IconTurnNext = drawn("IconTurnNext", <path d="m4 5 7 7-7 7M12 5l7 7-7 7" />, {
  strokeWidth: "2.2",
  strokeLinecap: "round",
  strokeLinejoin: "round",
});

export const IconCheck = drawn("IconCheck", <path d="m5 12.5 4.5 4.5L19 7.5" />, {
  strokeWidth: "2.6",
  strokeLinecap: "round",
  strokeLinejoin: "round",
});

export const IconClose = drawn("IconClose", <path d="M6 6l12 12M18 6 6 18" />, {
  strokeWidth: "2.2",
  strokeLinecap: "round",
});

export const IconUpload = drawn(
  "IconUpload",
  <path d="M12 15V3.5M7 8l5-4.5L17 8M4 15v4.5h16V15" />,
  { strokeLinecap: "round", strokeLinejoin: "round" },
);

export const IconDownload = drawn(
  "IconDownload",
  <path d="M12 3.5V15M7 10.5l5 4.5 5-4.5M4 15v4.5h16V15" />,
  { strokeLinecap: "round", strokeLinejoin: "round" },
);

export const IconBell = drawn(
  "IconBell",
  <path d="M6 9.5a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15.5 6 9.5M10 20.5a2.2 2.2 0 0 0 4 0" />,
  { strokeLinecap: "round", strokeLinejoin: "round" },
);

export const IconPerson = drawn(
  "IconPerson",
  <>
    <circle cx="12" cy="8" r="3.75" />
    <path d="M4.5 20.5a7.5 7.5 0 0 1 15 0" />
  </>,
  { strokeLinecap: "round", strokeLinejoin: "round" },
);

export const IconEye = drawn(
  "IconEye",
  <>
    <path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z" />
    <circle cx="12" cy="12" r="3" />
  </>,
  { strokeLinejoin: "round" },
);

export const IconFog = drawn("IconFog", <path d="M4 8h11M7 12h13M3 16h10M15 16h5M6 20h9" />, {
  strokeLinecap: "round",
});

export const IconLock = drawn(
  "IconLock",
  <>
    <rect x="4.5" y="10.5" width="15" height="10" rx="2" />
    <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
  </>,
  { strokeLinejoin: "round" },
);

export const IconFlag = drawn("IconFlag", <path d="M5 21V4M5 4.5h11l-2 4 2 4H5" />, {
  strokeLinecap: "round",
  strokeLinejoin: "round",
});

export const IconRefresh = drawn(
  "IconRefresh",
  <path d="M20 12a8 8 0 1 1-2.4-5.7L20 8.5M20 3.5v5h-5" />,
  { strokeLinecap: "round", strokeLinejoin: "round" },
);

export const IconLink = drawn(
  "IconLink",
  <path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1" />,
  { strokeLinecap: "round" },
);

export const IconFilter = drawn(
  "IconFilter",
  <>
    <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
    <circle cx="16" cy="7" r="2" />
    <circle cx="10" cy="17" r="2" />
  </>,
  { strokeLinecap: "round" },
);

export const IconMinus = drawn("IconMinus", <path d="M5 12h14" />, {
  strokeWidth: "2.2",
  strokeLinecap: "round",
});

export const IconWholeMap = drawn(
  "IconWholeMap",
  <>
    <path d="M3 5.5v13l6-2 6 2 6-2v-13l-6 2-6-2z" />
    <path d="M9 3.5v13M15 5.5v13" />
  </>,
  { strokeLinecap: "round", strokeLinejoin: "round" },
);

export const IconMotion = drawn(
  "IconMotion",
  <>
    <circle cx="15.5" cy="12" r="5.5" />
    <path d="M4 7.5h4.5M2.5 12H6M4 16.5h4.5" />
  </>,
  { strokeLinecap: "round" },
);

export const IconLog = drawn(
  "IconLog",
  <>
    <path d="M9 6h11M9 12h11M9 18h11" />
    <circle cx="4.5" cy="6" r="1.2" fill="currentColor" />
    <circle cx="4.5" cy="12" r="1.2" fill="currentColor" />
    <circle cx="4.5" cy="18" r="1.2" fill="currentColor" />
  </>,
  { strokeLinecap: "round" },
);

/** A cap, as a graduate's. */
export const IconLearn = drawn(
  "IconLearn",
  <>
    <path d="M2.5 9.5 12 5l9.5 4.5L12 14z" />
    <path d="M6.5 11.5V16c3 2.5 8 2.5 11 0v-4.5M21.5 9.5V15" />
  </>,
  { strokeLinecap: "round", strokeLinejoin: "round" },
);

export const IconRoute = drawn(
  "IconRoute",
  <>
    <circle cx="5.5" cy="18.5" r="2.5" />
    <circle cx="18.5" cy="5.5" r="2.5" />
    <path d="M8 18.5h7.5a3.5 3.5 0 0 0 0-7h-7a3.5 3.5 0 0 1 0-7H16" />
  </>,
  { strokeLinecap: "round", strokeLinejoin: "round" },
);

export const IconOpenSeat = drawn(
  "IconOpenSeat",
  <rect x="4" y="4" width="16" height="16" rx="1.5" />,
  { strokeDasharray: "3 2.4" },
);

export const IconChevronUp = drawn("IconChevronUp", <path d="m6 15 6-6 6 6" />, {
  strokeWidth: "2.2",
  strokeLinecap: "round",
  strokeLinejoin: "round",
});

/** Earlier and later in turn order. */
export const IconArrowUp = drawn("IconArrowUp", <path d="M12 19V5m-6 6 6-6 6 6" />, {
  strokeLinecap: "round",
  strokeLinejoin: "round",
});

export const IconArrowDown = drawn("IconArrowDown", <path d="M12 5v14m-6-6 6 6 6-6" />, {
  strokeLinecap: "round",
  strokeLinejoin: "round",
});

/** A busy key turns it a spoke at a time (`steps(8)`). */
export const IconSpinner = drawn(
  "IconSpinner",
  <>
    <path d="M12 3.5v3.5" />
    <path d="m18 6-2.5 2.5" opacity="0.3" />
    <path d="M20.5 12H17" opacity="0.35" />
    <path d="m18 18-2.5-2.5" opacity="0.45" />
    <path d="M12 20.5V17" opacity="0.55" />
    <path d="m6 18 2.5-2.5" opacity="0.65" />
    <path d="M3.5 12H7" opacity="0.8" />
    <path d="m6 6 2.5 2.5" opacity="0.9" />
  </>,
  { strokeLinecap: "round" },
);

const roundJoins = { strokeLinecap: "round", strokeLinejoin: "round" } as const;

/** Play an archive from where it stands. */
export const IconStart = drawn("IconStart", <path d="M7 4.5v15l12-7.5z" />, roundJoins);

export const IconPause = drawn("IconPause", <path d="M8 5v14M16 5v14" />, roundJoins);

export const IconUndo = drawn(
  "IconUndo",
  <path d="M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />,
  roundJoins,
);

export const IconRedo = drawn(
  "IconRedo",
  <path d="m15 14 5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />,
  roundJoins,
);

export const IconKeyboard = drawn(
  "IconKeyboard",
  <>
    <rect x="2.5" y="6" width="19" height="12" rx="2" />
    <path d="M6.5 10h.01M10 10h.01M13.5 10h.01M17 10h.01M7.5 14h9" />
  </>,
  roundJoins,
);

export const IconErase = drawn(
  "IconErase",
  <path d="m7 21-4-4 10-10 8 8-6 6M7 21h13M8 12l7 7" />,
  roundJoins,
);

/** The unit comes off; the ground stays. */
export const IconLift = drawn("IconLift", <path d="M12 15V4M8 8l4-4 4 4M5 20h14" />, roundJoins);

export const IconFork = drawn(
  "IconFork",
  <>
    <circle cx="6" cy="5" r="2" />
    <circle cx="18" cy="5" r="2" />
    <circle cx="12" cy="19" r="2" />
    <path d="M6 7v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V7M12 12v5" />
  </>,
  roundJoins,
);

export const IconExternal = drawn(
  "IconExternal",
  <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />,
  roundJoins,
);

export const IconWarn = drawn(
  "IconWarn",
  <path d="M12 4 2.5 20h19zM12 10v4.5M12 17.5h.01" />,
  roundJoins,
);

export const IconAlert = drawn(
  "IconAlert",
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7.5v5.5M12 16.5h.01" />
  </>,
  roundJoins,
);

export const IconSearch = drawn(
  "IconSearch",
  <>
    <circle cx="11" cy="11" r="7" />
    <path d="m20 20-4-4" />
  </>,
  { strokeLinecap: "round" },
);

export const IconInfo = drawn(
  "IconInfo",
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v5M12 8h.01" />
  </>,
  { strokeLinecap: "round" },
);
