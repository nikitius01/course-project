// Окна, секции здания и деревья повторяются с помощью элементов SVG.
export default function Campus() {
  return (
    <svg aria-hidden="true" viewBox="0 0 640 540" width="100%">
      <defs>
        <pattern id="win" width="40" height="51" patternUnits="userSpaceOnUse">
          <rect x="7" y="6" width="23" height="34" fill="#226363" />
          <path d="M7 17h23M18 6v34" stroke="#90c6b7" strokeWidth="2" />
          <path d="M4 41h29" stroke="#f6f0cb" strokeWidth="4" />
        </pattern>
        <g id="tree">
          <path
            d="M0 0Q-48 5 -34 -63Q-37 -86 0 -151Q26 -116 32 -75Q54 -7 0 0"
            fill="currentColor"
          />
          <path
            d="M0 25V-115M0 -42L-22 -70M0 -65L18 -90"
            fill="none"
            stroke="#153e40"
            strokeWidth="3"
          />
        </g>
      </defs>
      <circle cx="412" cy="214" r="165" fill="#ffca78" />
      <path
        d="M15 175h178q-17-20-45-17q-33-52-73 0q-45-8-60 17M443 104h164q-13-15-38-16q-30-42-66-2q-35-5-60 18"
        fill="#d2ebd5"
      />
      <path d="M0 302Q117 217 287 289T640 230V540H0" fill="#65aa97" />
      <path d="M0 340Q118 254 310 330T640 315V540H0" fill="#30877b" />
      <g fill="none" stroke="#164846" strokeWidth="3.5" strokeLinecap="round">
        {[
          [202, 103],
          [244, 80],
          [257, 126],
          [520, 175],
        ].map(([x, y]) => (
          <path key={x} d={'M' + x + ' ' + y + 'q12 0 16 10q4-11 17-11'} />
        ))}
      </g>
      <path d="M48 274H584V458H48" fill="#e1d8ae" />
      <path d="M48 278H584V433H48" fill="url(#win)" />
      <path d="M36 271H595M48 444H584" stroke="#fcf1ce" strokeWidth="12" />
      <path d="M48 258H584L559 234H76Z" fill="#235459" />
      <path d="M274 226V129H366V226" fill="#ffefc9" />
      <path d="M260 132L320 79L380 132Z" fill="#20585b" />
      <path d="M320 84V23" stroke="#164846" strokeWidth="4" />
      <path d="M322 23q22-10 48 4v26q-25-13-48-4" fill="#fb865a" />
      <circle cx="320" cy="169" r="26" fill="#29645f" />
      <circle cx="320" cy="169" r="21" fill="#f3edc8" />
      <path d="M320 153v17l11 6" stroke="#285658" strokeWidth="4" fill="none" />
      <path d="M186 263L320 189L454 263V444H186" fill="#afac87" />
      <path d="M180 258L320 185L460 258Z" fill="#ffefcc" stroke="#fff5da" strokeWidth="7" />
      <path d="M207 250L320 196L433 250Z" fill="#d0bb89" />
      <path d="M290 225l30-12 30 12-30 12Z M300 232v9q20 9 40 0v-9l-20 8" fill="#2b5f5a" />
      <path d="M208 284H432V438H208" fill="#25585a" />
      <path d="M208 279H432V382H208" fill="url(#win)" />
      {[198, 242, 286, 338, 382, 426].map((x) => (
        <g key={x} fill="#ffefc9">
          <rect x={x} y="276" width="16" height="156" />
          <rect x={x - 5} y="275" width="26" height="10" />
          <rect x={x - 4} y="425" width="24" height="10" />
        </g>
      ))}
      <path
        d="M182 269H458M179 441H461M168 455H472M155 469H485"
        stroke="#fff1d2"
        strokeWidth="12"
      />
      <path d="M0 459H640V540H0" fill="#579e77" />
      <path d="M162 458H478L593 540H47Z" fill="#edd6a4" />
      <path d="M155 469H485M135 482H505M115 496H525" stroke="#c5a67a" strokeWidth="6" />
      {[
        [-2, 452, 1.3],
        [54, 446, 0.86],
        [101, 460, 1.15],
        [154, 457, 0.65],
        [511, 450, 0.8],
        [567, 455, 1.42],
        [628, 443, 0.95],
      ].map(([x, y, s], i) => (
        <use
          key={i}
          href="#tree"
          transform={'translate(' + x + ' ' + y + ') scale(' + s + ')'}
          color={i % 2 ? '#62aa72' : '#17685c'}
        />
      ))}
      <path
        d="M0 450Q55 400 112 469Q155 451 218 540H0M640 426Q580 412 553 467Q470 463 412 540H640"
        fill="#104c49"
      />
      <path d="M0 514Q64 456 168 540H0M640 496Q554 460 492 540H640" fill="#123d3c" />
    </svg>
  );
}
