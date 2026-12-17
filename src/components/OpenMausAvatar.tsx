export type AvatarState = "idle" | "listening" | "speaking" | "working";

/**
 * On-screen assistant avatar. Pure SVG plus CSS animations: ears pulse while
 * listening, the mouth moves and sound rings spread while speaking, and the
 * whole figure roams and waves its arms while it works. It stays still for
 * visitors who ask their system to reduce motion.
 */
export default function OpenMausAvatar({
  state = "idle",
  name = "OpenMaus",
  size = "md",
}: {
  state?: AvatarState;
  name?: string;
  size?: "sm" | "md" | "lg";
}) {
  return (
    <div
      className={`maus-avatar maus-${size}`}
      data-state={state}
      data-testid="openmaus-avatar"
      role="img"
      aria-label={`${name} is ${state}`}
    >
      <svg viewBox="0 0 132 128" className="maus-figure" aria-hidden="true" focusable="false">
        <g className="maus-roam">
          <g className="maus-rings">
            <circle cx="66" cy="58" r="46" className="maus-ring maus-ring-1" />
            <circle cx="66" cy="58" r="56" className="maus-ring maus-ring-2" />
          </g>
          <g className="maus-ears">
            <circle cx="36" cy="31" r="15" className="maus-ear" />
            <circle cx="36" cy="31" r="8" className="maus-ear-inner" />
            <circle cx="96" cy="31" r="15" className="maus-ear" />
            <circle cx="96" cy="31" r="8" className="maus-ear-inner" />
          </g>
          <ellipse cx="66" cy="115" rx="26" ry="4" className="maus-ground-shadow" />
          <g className="maus-body">
            <rect x="48" y="84" width="36" height="28" rx="13" className="maus-torso" />
            <circle cx="66" cy="98" r="4" className="maus-core" />
            <path d="M46 92 Q32 96 30 108" className="maus-arm maus-arm-l" />
            <path d="M86 92 Q100 96 102 108" className="maus-arm maus-arm-r" />
          </g>
          <g className="maus-head">
            <path d="M66 14 L66 22" className="maus-antenna" />
            <circle cx="66" cy="12" r="4" className="maus-antenna-dot" />
            <rect x="28" y="26" width="76" height="60" rx="28" className="maus-skull" />
            <ellipse cx="66" cy="66" rx="20" ry="15" className="maus-muzzle" />
            <g className="maus-eyes">
              <circle cx="52" cy="52" r="5.5" className="maus-eye" />
              <circle cx="80" cy="52" r="5.5" className="maus-eye" />
              <circle cx="53.5" cy="50.5" r="1.7" className="maus-eye-glint" />
              <circle cx="81.5" cy="50.5" r="1.7" className="maus-eye-glint" />
            </g>
            <circle cx="66" cy="62" r="4" className="maus-nose" />
            <ellipse cx="66" cy="71" rx="6.5" ry="2.4" className="maus-mouth" />
            <path d="M42 64 L26 60 M42 69 L25 70 M90 64 L106 60 M90 69 L107 70" className="maus-whiskers" />
          </g>
          <g className="maus-dots">
            <circle cx="108" cy="24" r="3.5" />
            <circle cx="118" cy="16" r="2.8" />
            <circle cx="126" cy="9" r="2.2" />
          </g>
        </g>
      </svg>
    </div>
  );
}
