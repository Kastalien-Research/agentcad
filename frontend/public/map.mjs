import { color, desk, hub, icon } from './art.mjs';
import { clock, esc, name, tool } from './format.mjs';
import { mapAgents, statuses } from './model.mjs';

// Desk centres in a common diagram coordinate system. A small team has
// room for its current assignments. Larger rosters share two cable trunks.
export function layout(n, portrait = false) {
  if (portrait && n <= 8) {
    const middle = 268;
    const pairs = Math.ceil(n / 2);
    if (n < 3)
      return {
        width: 536,
        height: n === 1 ? 435 : 610,
        centre: [middle, n === 1 ? 320 : 306],
        points: [
          [middle, 106],
          [middle, 510],
        ].slice(0, n),
      };
    const height = pairs === 2 ? 610 : 670;
    const y = pairs === 2 ? [106, 510] : pairs === 3 ? [106, 335, 564] : [76, 247, 423, 594];
    return {
      width: 536,
      height,
      centre: [middle, n === 5 ? 293 : height / 2],
      points: Array.from({ length: n }, (_, i) => [
        i === n - 1 && n % 2 ? middle : i % 2 ? 433 : 103,
        y[Math.floor(i / 2)],
      ]),
    };
  }
  if (n === 1) return { width: 780, height: 420, centre: [608, 210], points: [[172, 210]] };
  if (n === 2)
    return {
      width: 920,
      height: 450,
      centre: [460, 225],
      points: [
        [130, 225],
        [790, 225],
      ],
    };
  const width = 1000;
  const height = 620;
  const points = [
    [],
    [],
    [],
    [
      [204, 145],
      [796, 145],
      [500, 508],
    ],
    [
      [212, 143],
      [788, 143],
      [212, 470],
      [788, 470],
    ],
    [
      [263, 113],
      [737, 113],
      [136, 361],
      [864, 361],
      [500, 518],
    ],
    [
      [257, 105],
      [743, 105],
      [124, 310],
      [876, 310],
      [257, 515],
      [743, 515],
    ],
    [
      [175, 105],
      [500, 105],
      [825, 105],
      [124, 310],
      [876, 310],
      [267, 515],
      [733, 515],
    ],
    [
      [175, 105],
      [500, 105],
      [825, 105],
      [124, 310],
      [876, 310],
      [175, 515],
      [500, 515],
      [825, 515],
    ],
  ];
  if (n <= 8) {
    return { points: points[n], width, height, centre: [500, [3, 5].includes(n) ? 274 : 310] };
  }
  const columns = Math.ceil(Math.sqrt(n / (portrait ? 8 : 4)));
  const rows = Math.ceil(n / (2 * columns));
  const w = 250 + columns * 340;
  const h = rows * 142;
  return {
    width: w,
    height: h,
    centre: [w / 2, h / 2],
    points: Array.from({ length: n }, (_, i) => {
      const side = i % 2 ? 1 : -1;
      return [
        w / 2 + side * (215 + (Math.floor(i / 2) % columns) * 170),
        (Math.floor(i / (2 * columns)) + 0.5) * 142,
      ];
    }),
  };
}

function cable([x, y], [cx, cy], compact, sign) {
  const dx = cx - x;
  const dy = cy - y;
  if (compact) {
    const trunk = cx - Math.sign(dx) * 110;
    return `M${x} ${y} H${trunk} V${cy} H${cx}`;
  }
  // Rounded bends give the orthogonal runs space to turn at the Hub.
  if (Math.abs(dx) < 90 || Math.abs(dy) < 30) return `M${x} ${y} L${cx} ${cy}`;
  const mx = x + dx * (Math.abs(dx) < 210 ? 0.66 : 0.48);
  const bend = Math.min(Math.abs(dy / 2), 32);
  const hx = Math.sign(dx) * bend;
  const hy = Math.sign(dy) * bend;
  const offset = sign * Math.min(Math.abs(dy) * 0.4, 24);
  return `M${x} ${y} H${mx - hx} Q${mx} ${y} ${mx} ${y + hy}
    L${mx} ${cy + offset - hy} Q${mx} ${cy + offset} ${mx + hx} ${cy + offset} H${cx}`;
}

function wire(point, centre, compact, agent, lit, sending, receiving) {
  const d = cable(point, centre, compact, Math.sign(point[1] - centre[1]));
  const ink = agent.incoming.length ? '#e68a17' : color(agent);
  const packet = (
    reverse,
  ) => `<circle class="packet" visibility="hidden" fill="${ink}" stroke="white" stroke-width="2" r="6">
      <set attributeName="visibility" to="visible" begin="${reverse ? '.78s' : '0s'}" dur=".85s"/>
      <animateMotion path="${d}" dur=".85s" begin="${reverse ? '.78s' : '0s'}" calcMode="linear" keyPoints="${reverse ? '1;0' : '0;1'}" keyTimes="0;1"/>
    </circle>`;
  return `<g fill="none" stroke-linecap="round">
    ${compact ? '' : `<path d="${d}" stroke="#fff" stroke-width="7"/>`}
    <path d="${d}" stroke="${lit || !compact ? ink : '#bdcce2'}" stroke-opacity="${lit || compact ? 1 : 0.52}"
      stroke-width="${lit ? 3.5 : 2.3}" ${!agent.tasks.length && !lit ? 'stroke-dasharray="6 6"' : ''}/>
    ${compact ? '' : `<circle r="4" fill="white" stroke="${ink}" stroke-width="2.3" cx="${point[0] + Math.sign(centre[0] - point[0]) * 79}" cy="${point[1] + (centre[0] === point[0] ? Math.sign(centre[1] - point[1]) * 62 : 0)}"/>`}
    ${sending ? packet(false) : ''}
    ${receiving ? packet(true) : ''}
  </g>`;
}

function station(model, agent, [x, y], cx, compact, focus) {
  const task = agent.tasks[0];
  const incoming = agent.incoming.length;
  const message = incoming ? incoming + ' pending' : agent.tasks.length > 1 ? agent.tasks.length + ' tasks' : '';
  const target = model.tasks.get(agent.incoming[0]?.targetProblemId);
  const affected = target && statuses[target.status] + ' · ' + target.title;
  const last = model.tasks.get(agent.last?.taskId);
  const previous = last && ['resolved', 'closed'].includes(last.status) ? 'Last · ' + last.title : null;
  const title =
    task?.title ?? affected ?? previous ?? (agent.role === 'coordinator' ? 'Coordinator' : 'No current task');
  const lit = focus.includes(agent.id);
  return `<button class="station ${lit ? 'lit' : ''}" style="left:${x}px;top:${y}px;--ink:${color(agent)}"
      data-agent="${esc(agent.id)}" title="${esc(agent.name)} · ${esc(title)}">
    ${desk(agent, x < cx)}
    ${lit && focus.length === 2 ? `<span class="direction">${focus[0] === agent.id ? 'From' : 'To'}</span>` : ''}
    <span class="nameplate">
      <i class="dot ${incoming ? 'waiting' : task ? 'assigned' : ''}"></i>
      <b>${name(model, agent.id)}</b>
      ${message ? `<small>${message}</small>` : ''}
    </span>
    ${compact ? '' : `<span class="assignment">${esc(title)}</span>`}
  </button>`;
}

export function drawMap(model, scope, focus = [], pulse = [], portrait = false) {
  const agents = mapAgents(model, scope, focus);
  const { points, centre, width, height } = layout(agents.length, portrait);
  const compact = agents.length > (portrait ? 6 : 8);
  const senders = new Set(pulse.map(([source]) => source));
  const receivers = new Set(pulse.map(([, target]) => target));
  const wires = agents.map((agent, i) =>
    wire(
      points[i],
      centre,
      compact,
      agent,
      focus.includes(agent.id),
      senders.has(agent.id),
      receivers.has(agent.id),
    ),
  );
  const labels =
    portrait || agents.length > 2
      ? ''
      : agents
          .map(({ last }, i) =>
            last
              ? `<button class="wire-label" data-event="${esc(last.key)}" style="left:${(points[i][0] + centre[0]) / 2}px;top:${centre[1]}px">
      <b>${icon(last.category, 14)} ${esc(last.title)}</b><time>${clock(last.at)}</time></button>`
              : '',
          )
          .join('');
  const working = model.current.length;
  const options = [
    ['overview', 'Overview', mapAgents(model, 'overview').length],
    ['work', 'Current work', working],
    ['recent', 'Recent', Math.min(model.roster.length, 6)],
    ['all', 'All agents', model.roster.length],
  ];
  return `<div class="map-toolbar">
    <div><h1>Agent map</h1><p>${agents.length} of ${model.roster.length} agents shown</p></div>
    <label class="select">${icon('team', 17)}
      <select id="scope" aria-label="Agents on map">${options
        .map(
          ([key, label, n]) => `<option value="${key}" ${scope === key ? 'selected' : ''}>${label} (${n})</option>`,
        )
        .join('')}</select>
      ${icon('down', 14)}
    </label>
  </div>
  <div id="camera">
    <div id="world" class="${compact ? 'compact' : ''} ${portrait ? 'portrait' : ''} ${focus.length === 2 ? 'pairing' : ''}" style="width:${width}px;height:${height}px">
      <svg aria-hidden="true" class="wires" viewBox="0 0 ${width} ${height}">${wires.join('')}</svg>
      <button class="station hub" style="left:${centre[0]}px;top:${centre[1]}px" data-action="overview" title="Workspace overview">
        ${hub()}<span class="nameplate">MCP Hub</span>
      </button>
      ${agents.map((a, i) => station(model, a, points[i], centre[0], compact, focus)).join('')}
      ${labels}
    </div>
    ${agents.length ? '' : `<div class="map-empty">${model.roster.length ? 'No assignments or pending impacts' : 'Waiting for the first agent to join'}</div>`}
  </div>
  <div class="map-footer">
    <div class="zoom">
      ${tool('out', 'minus', 'Zoom out')}<button data-action="fit" id="scale" title="Fit map"></button>${tool('in', 'plus', 'Zoom in')}
      ${tool('fit', 'fit', 'Fit map')}
    </div>
    <div class="legend">
      <span><i class="dot assigned"></i>In progress</span>
      <span><i class="dot waiting"></i>Pending impact</span>
      <span><i class="dot"></i>Unassigned</span>
    </div>
  </div>`;
}

export class Camera {
  constructor() {
    this.resize = new ResizeObserver(() => this.draw());
    this.reset();
  }

  reset() {
    this.zoom = 1;
    this.x = this.y = 0;
    this.draw();
  }

  mount(el) {
    this.resize.disconnect();
    this.el = el;
    if (!el) return;
    this.world = el.querySelector('#world');
    this.resize.observe(el);
    this.draw();
    let drag;
    el.onpointerdown = (e) => {
      if (e.button === 0) drag = { x: e.clientX, y: e.clientY, startX: this.x, startY: this.y, id: e.pointerId };
    };
    el.onpointermove = (e) => {
      if (drag?.id !== e.pointerId || !e.buttons) return;
      const x = e.clientX - drag.x,
        y = e.clientY - drag.y;
      if (Math.hypot(x, y) < 5 && !el.hasPointerCapture(e.pointerId)) return;
      el.setPointerCapture(e.pointerId);
      this.x = drag.startX + x;
      this.y = drag.startY + y;
      this.draw();
    };
    el.onpointerup = el.onpointercancel = () => {
      drag = null;
    };
    el.onwheel = (e) => {
      if (e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      this.adjust(Math.exp(-e.deltaY * 0.002));
    };
  }

  adjust(factor) {
    this.zoom = Math.min(4, Math.max(0.5, this.zoom * factor));
    this.draw();
  }

  draw() {
    if (!this.el) return;
    const h = this.el.clientHeight,
      w = this.el.clientWidth;
    const fit = Math.min(w / this.world.offsetWidth, h / this.world.offsetHeight, 1.35);
    const scale = fit * this.zoom;
    const xLimit = Math.max(w / 3, (this.world.offsetWidth * scale) / 2 - w / 3);
    const yLimit = Math.max(h / 3, (this.world.offsetHeight * scale) / 2 - h / 3);
    this.x = Math.min(xLimit, Math.max(-xLimit, this.x));
    this.y = Math.min(yLimit, Math.max(-yLimit, this.y));
    this.world.style.setProperty('--boost', Math.min(1.3, Math.max(1, 0.96 / fit)));
    this.world.style.transform = `translate(${this.x}px,${this.y}px) scale(${scale}) translate(-50%,-50%)`;
    document.querySelector('#scale').textContent = Math.round(this.zoom * 100) + '%';
  }
}
