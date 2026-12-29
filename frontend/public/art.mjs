// Original miniature workstations. The same head and colour follow a member
// from their desk into the event stream, the timeline and the task board.
const paint = [
  ['#8270ef', '#bcb2ff', '#6051ca', '#5142a7'],
  ['#18b7ab', '#8aede0', '#169a94', '#10716e'],
  ['#f58643', '#ffc187', '#dd652c', '#b74b1c'],
  ['#528dfa', '#a9d6ff', '#3e6be1', '#2854b9'],
  ['#df679d', '#ffb5d0', '#bf5287', '#9e396b'],
  ['#90b83f', '#d4ec8e', '#70982f', '#4d7421'],
  ['#d99b24', '#ffdb78', '#bc7719', '#965613'],
  ['#26b7d9', '#91e5f3', '#1788b8', '#105e9c'],
  ['#aa67ed', '#d7b3ff', '#8c51c9', '#7134ab'],
  ['#ef635e', '#ffc5b3', '#da4852', '#a53643'],
  ['#3bbb7c', '#9be9be', '#248e62', '#176c55'],
  ['#6679ad', '#b3c4eb', '#485e95', '#2f4779'],
];
export const color = (a) => paint[((a?.ordinal ?? 1) - 1) % paint.length][0];

function head(agent) {
  const [base, light, shade, deep] = paint[(agent.ordinal - 1) % paint.length];
  return `<path d="M38 17V7" fill="none" stroke="#344466" stroke-width="3.5"/>
    <circle cx="38" cy="6" r="5" fill="${shade}"/><circle cx="37" cy="5" r="3.5" fill="${light}"/>
    <rect x="0" y="29" width="13" height="19" rx="6" fill="${deep}"/>
    <path d="M5 28Q5 17 18 15L42 11Q49 10 56 14L66 20Q72 24 72 34L71 46Q70 55 61 58L33 65Q26 67 20 63L10 57Q4 53 4 44Z" fill="${deep}"/>
    <path d="M5 26Q5 16 18 14L42 10Q49 9 56 13L66 19Q72 23 72 33L71 43Q71 52 61 55L34 62Q26 64 20 60L10 55Q4 51 4 42Z" fill="${base}"/>
    <path d="M6 23Q9 16 18 14L42 10Q49 9 56 13L66 19Q69 21 70 24L53 28Q47 23 39 24L15 28Q7 30 6 36Z" fill="${light}"/>
    <path d="M64 20Q72 21 72 33L71 43Q71 52 61 55L51 58Q56 55 56 47V33Q56 28 51 26Z" fill="${shade}"/>
    <path d="M5 30Q5 19 17 20L40 23Q52 24 52 36V49Q52 61 39 60L17 56Q5 54 5 43Z" fill="${base}"/>
    <path d="M8 32Q8 23 18 24L39 27Q48 28 48 37V47Q48 56 39 55L17 52Q8 50 8 43Z" fill="#172743" stroke="${light}" stroke-width="1.5"/>
    <path d="M12 31Q13 26 20 27L37 29L12 43Z" fill="#304262"/>
    <g class="eyes" fill="#ebffff" transform="skewY(8)"><rect x="16" y="30" width="5.2" height="11" rx="2.6"/><rect x="32" y="30" width="5.2" height="11" rx="2.6"/></g>
    <path d="M57 36Q58 31 64 30L70 29Q76 30 76 37V43Q75 48 70 49L64 51Q57 51 57 44Z" fill="${deep}"/>
    <path d="M62 37Q63 31 69 30Q76 28 76 36V42Q76 48 69 49Q62 50 62 43Z" fill="${light}"/>
    <path d="M66 38Q67 34 70 34Q73 34 73 37V41Q72 45 69 45Q66 45 66 42Z" fill="${base}"/>
    <path d="M21 16L38 13" stroke="#fff" stroke-width="2" stroke-linecap="round" opacity=".68"/>`;
}

export function avatar(agent) {
  return agent ? `<svg class="avatar" aria-hidden="true" viewBox="-2 -2 82 71">${head(agent)}</svg>` : icon('hub');
}

export function desk(agent, flip) {
  const [base, light, shade, deep] = paint[(agent.ordinal - 1) % paint.length];
  return `<svg class="desk" aria-hidden="true" viewBox="0 0 200 160">
    <g transform="${flip ? 'translate(200 0) scale(-1 1)' : ''}">
    <path d="M10 111L97 67Q103 64 111 68L189 107Q197 112 189 116L105 158Q100 160 94 158L10 116Q4 114 10 111" fill="#2a4470" opacity=".09"/>
    <path d="M8 101L98 66L192 101V109Q192 112 188 114L106 155Q100 158 94 155L12 114Q8 112 8 109Z" fill="#a8b9d1"/>
    <path d="M8 101L100 138V156Q97 156 94 155L12 114Q8 112 8 109Z" fill="#c5d3e6"/>
    <path d="M12 96L94 55Q100 52 106 55L188 96Q197 101 188 106L106 147Q100 150 94 147L12 106Q3 101 12 96Z" fill="#f7faff" stroke="#c0d0e4"/>
    <path d="M19 99L94 61Q100 58 106 61L181 99Q186 101 181 104L106 141Q100 144 94 141L19 104Q14 101 19 99Z" fill="#e5edf8"/>
    <path d="M19 99L94 61Q100 58 106 61L181 99Q186 101 181 104L106 141Q100 144 94 141L19 104Q14 101 19 99Z" fill="${light}" opacity=".31"/>
    <path d="M35 119L66 135" stroke="${base}" stroke-linecap="round" stroke-width="3"/>
    <path d="M142 132L161 122" stroke="#fff" stroke-linecap="round" stroke-width="2"/>
    <path d="M29 105L97 73L169 104L101 139Z" fill="#556a95" opacity=".19"/>
    <ellipse cx="138" cy="104" rx="29" ry="10" fill="${deep}" opacity=".24"/>
    <path d="M113 95L133 105L165 90V63Q165 57 159 59L134 70Z" fill="#384868"/>
    <path d="M136 72L163 59L168 62V91L138 106Z" fill="#657596"/>
    <path d="M139 75L169 61V90L139 105Z" fill="#465979"/>
    <rect x="106" y="63" width="41" height="35" rx="12" fill="${shade}"/>
    <path d="M110 65L132 68L131 89L108 87Z" fill="${light}"/>
    <path d="M116 78L124 80" stroke="${base}" stroke-width="4" stroke-linecap="round"/>
    <path d="M102 75L91 84" fill="none" stroke="${deep}" stroke-width="11" stroke-linecap="round"/>
    <g transform="translate(92 0) scale(1.01)">${head(agent)}</g>
    <path d="M32 89L80 72L142 98V108L94 132L32 101Z" fill="#8495b7"/>
    <path d="M32 89L94 119V132L32 101Z" fill="#a9bad8"/>
    <path d="M41 94V110L47 113V97M94 119V133L101 130V116" fill="#526587"/>
    <path d="M30 84L73 64L145 94V100L94 125L30 93Z" fill="#afc1da"/>
    <path d="M30 85L94 116V125L30 93Z" fill="#c3d0e6"/>
    <path d="M30 85L80 61L145 94L94 118Z" fill="#fff" stroke="#d7e1ef"/>
    <path d="M41 86L65 75L92 88L69 100Z" fill="#a7b7cc"/>
    <path d="M47 84L66 75L86 85L67 94Z" fill="#617495"/>
    <path d="M60 84L66 87V67H60Z" fill="#344769"/>
    <path d="M29 44L36 40Q38 39 41 41L85 62Q89 64 89 68V94L82 98Z" fill="#273755"/>
    <path d="M28 48Q28 42 33 44L80 67Q83 68 83 72V95Q83 100 78 97L31 74Q28 73 28 69Z" fill="#435577"/>
    <path d="M32 49L79 72V92L32 69Z" fill="#132748"/>
    <g transform="translate(36 54) skewY(26)">
      <path d="M0 0H14M0 4H7M4 12H17" stroke="${light}" stroke-width="2"/>
      <path d="M17 0H26M11 4H29M0 8H11M21 12H30" stroke="#81cafa" stroke-width="2"/>
      <path d="M14 8H22" stroke="#f9c47b" stroke-width="2"/>
    </g>
    <path d="M84 97L108 85L127 94L102 107Z" fill="#657a9e"/>
    <path d="M84 95L108 83L127 92L102 105Z" fill="#c6d7ec"/>
    <path d="M91 95L110 86M95 97L114 88M99 99L118 90M103 101L121 92" stroke="#52678a" stroke-width="1.8" stroke-dasharray="3 1.5"/>
    <path d="M143 78L142 87Q142 91 136 93L125 97" fill="none" stroke="${deep}" stroke-width="13" stroke-linecap="round"/>
    <path d="M143 77L142 85Q142 88 137 90L125 94" fill="none" stroke="${base}" stroke-width="12" stroke-linecap="round"/>
    <ellipse cx="121" cy="95" rx="8" ry="6" fill="${light}"/>
    <ellipse cx="97" cy="84" rx="7" ry="5" fill="${light}"/>
    <g transform="translate(${agent.ordinal % 2 ? '44 112' : '165 103'})">
      <ellipse rx="10" ry="4" cy="1" fill="#607298" opacity=".25"/>
      <path d="M-9 -10L-7 0Q0 5 7 0L9 -10" fill="#fbfdff"/><path d="M0 2Q7 2 8 -2L9 -10H0Z" fill="#bdcde3"/>
      <ellipse cy="-10" rx="9" ry="4" fill="#fff"/><ellipse cy="-10" rx="7" ry="3" fill="#365f59"/>
      <path d="M0 -9Q-10 -11 -11 -23Q-2 -21 0 -9" fill="#229579"/>
      <path d="M0 -9Q-5 -18 0 -29Q6 -23 1 -9" fill="#51c78c"/>
      <path d="M1 -9Q2 -20 12 -21Q10 -12 1 -9" fill="#36a974"/>
    </g>
    </g></svg>`;
}

export function hub() {
  const layer = (y, top) => `<g transform="translate(0 ${y})">
    <path d="M21 38L80 16L139 38V53Q139 58 132 61L88 83Q80 87 72 83L28 61Q21 58 21 53Z" fill="${top ? '#2c59da' : '#243f9a'}"/>
    <path d="M21 38L80 62V85Q76 85 72 83L28 61Q21 58 21 53Z" fill="${top ? '#497df8' : '#3759bd'}"/>
    <path d="M28 32L72 10Q80 6 88 10L132 32Q146 39 132 46L88 68Q80 72 72 68L28 46Q14 39 28 32Z" fill="${top ? '#659aff' : '#9aeaff'}" stroke="${top ? '#80b9ff' : '#8bdfff'}" stroke-width="2"/>
    <path d="M28 47L72 69Q80 73 88 69L132 47" fill="none" stroke="#bdedff" stroke-width="1.5" opacity=".75"/>
    <path d="M31 55L47 63" stroke="#142f86" stroke-linecap="round" stroke-width="4"/>
    <path d="M32 54L45 61" stroke="#9efaff" stroke-linecap="round" stroke-width="2.3"/>
    <g fill="#a0f8ff"><circle cx="122" cy="58" r="1.9"/><circle cx="128" cy="55" r="1.9"/></g>
    </g>`;
  return `<svg aria-hidden="true" class="server" viewBox="0 0 160 137">
    <path d="M6 89L75 55Q80 53 85 55L154 89Q161 93 154 97L85 132Q80 135 75 132L6 97Q-1 93 6 89Z" fill="#d9e7ff" stroke="#a3c5fb" stroke-width="1.5"/>
    <path d="M14 89L76 58L146 89Q152 93 146 96L85 127Q80 129 75 127L14 96Q8 93 14 89Z" fill="#8bb4fe" opacity=".47"/>
    ${layer(39, false)}${layer(20, false)}${layer(1, true)}
    <path d="M49 38L80 22L111 38L80 54Z" fill="#fff"/>
    <path d="M51 44L80 59L109 44M51 50L80 65L109 50" stroke="#fff" stroke-width="2.6" stroke-linejoin="round" fill="none"/>
    </svg>`;
}

const symbols = {
  map: '<rect x="9" y="3" width="6" height="5" rx="1"/><path d="M12 8v4M5 16v-4h14v4"/><rect x="2" y="16" width="6" height="5" rx="1"/><rect x="16" y="16" width="6" height="5" rx="1"/>',
  timeline: '<path d="M3 3v18M7 6h8M11 12h10M7 18h6" stroke-width="2.3"/>',
  tasks: '<path d="M9 6h11M9 12h11M9 18h11M3 5l1.5 1.5L7 3.5M3 11l1.5 1.5L7 9.5"/><circle cx="4.5" cy="18" r="1"/>',
  feed: '<path d="M2 12h5l3-9 4 18 3-9h5"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  left: '<path d="m15 6-6 6 6 6"/>',
  right: '<path d="m9 6 6 6-6 6"/>',
  search: '<circle cx="10" cy="10" r="6.8"/><path d="m15 15 6 6"/>',
  filter:
    '<path d="M3 6h5m4 0h9M3 12h11m4 0h3M3 18h5m4 0h9"/><circle cx="10" cy="6" r="2"/><circle cx="16" cy="12" r="2"/><circle cx="10" cy="18" r="2"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.3 9a2.8 2.8 0 1 1 4 2.5c-1 .5-1.3 1-1.3 2.1M12 17h.01"/>',
  pause: '<path d="M8 5v14M16 5v14" stroke-width="3.4"/>',
  play: '<path d="M6 4 20 12 6 20Z" fill="currentColor"/>',
  back: '<path d="M5 5v14M19 5 9 12l10 7Z" fill="currentColor"/>',
  next: '<path d="M19 5v14M5 5l10 7-10 7Z" fill="currentColor"/>',
  fit: '<path d="M4 9V4h5M15 4h5v5m0 6v5h-5m-6 0H4v-5"/>',
  minus: '<path d="M5 12h14"/>',
  plus: '<path d="M5 12h14M12 5v14"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  team: '<circle cx="9" cy="8" r="3"/><path d="M2 19c1-7 13-7 14 0M16 5a3 3 0 0 1 0 6m2 3q4 1 4 5"/>',
  work: '<path d="M4 3v12q0 4 5 4h3m-8-7q11 0 13-6"/><circle cx="18" cy="5" r="2.5"/><circle cx="15" cy="19" r="2.5"/>',
  messages: '<path d="M20 14a4 4 0 0 1-4 4H9l-5 3v-13a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4Z"/><path d="M8 9h8m-8 4h5"/>',
  impacts: '<path d="m14 2-11 12h8l-1 8 11-12h-8Z"/>',
  hub: '<path d="m2 7 10-5 10 5-10 5L2 7Zm0 5 10 5 10-5M2 17l10 5 10-5"/>',
  check: '<path d="m4 12 5 5L20 6"/>',
  arrow: '<path d="M4 12h16m-6-6 6 6-6 6"/>',
  reset: '<path d="M4 10a8 8 0 1 1 1 7m-1-13v6h6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l4 2"/>',
  folder: '<path d="M3 6q0-2 2-2h5l2 3h7q2 0 2 2v9q0 2-2 2H5q-2 0-2-2Z"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M9 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13q1 0 1-1v-4"/>',
};

export function icon(key, size = 18) {
  return `<svg class="icon" aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${symbols[key]}</svg>`;
}
