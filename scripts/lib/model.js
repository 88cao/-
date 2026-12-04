'use strict';
// Builds one normalized design model from three sources:
//   1. .eprj3 folder (offline geometry: pins, tracks, pads, board)
//   2. live CLI netlist/BOM (authoritative connectivity and part values)
//   3. constraints.json (working conditions, rails, interfaces)
// Rules only ever read this model, never raw files.

const { parseComponentText, parseValue, parseDeviceDescription, SIZE_POWER } = require('./units');
const { loadProject } = require('./eprj3');

const POWER_HINTS = [
  [/^(GND|AGND|DGND|PGND|SGND|VSS|0V)\b/i, 0],
  [/^(VCC|VDD|VDDIO|VDD_?CORE|AVDD|DVDD|VREF\+?|VBAT|VBUS|VIN|VSYS|VOUT|PWR|5V|3V3|3\.3V|12V|24V|48V|1V8|1V2|2V5|5V0)\b/i, null]
];

function inferRailFromName(name) {
  if (!name) return null;
  const s = String(name).toUpperCase();
  if (/^(GND|AGND|DGND|PGND|SGND|VSS)/.test(s)) return { net: name, nominal: 0, min: 0, max: 0, ground: true };
  let m = s.match(/(\d+)V(\d+)/); // 3V3, 5V0, 1V8
  if (m) {
    const v = Number(`${m[1]}.${m[2]}`);
    return { net: name, nominal: v, min: v * 0.95, max: v * 1.05, inferred: true };
  }
  m = s.match(/^(\d+(?:\.\d+)?)V/); // 12V, 3.3V
  if (m) {
    const v = Number(m[1]);
    return { net: name, nominal: v, min: v * 0.9, max: v * 1.1, inferred: true };
  }
  m = s.match(/^(VIN|VBUS|VSYS|VCC|VDD|AVDD|DVDD|VBAT|VOUT|PWR)(\d+(?:\.\d+)?)?/);
  if (m) {
    const v = m[2] ? Number(m[2]) : null;
    return { net: name, nominal: v, min: v ? v * 0.9 : null, max: v ? v * 1.1 : null, inferred: true };
  }
  return null;
}

function refPrefix(ref) {
  const m = String(ref || '').match(/^([A-Za-z]+)/);
  return m ? m[1].toUpperCase() : '';
}

function inferCategory(part) {
  const p = refPrefix(part.ref);
  const text = `${part.value || ''} ${part.comment || ''} ${part.partType || ''} ${part.name || ''} ${part.mpn || ''}`.toUpperCase();
  if (p === 'R' || p === 'RN' || p === 'RP') return 'resistor';
  if (p === 'C') return 'capacitor';
  if (p === 'L') return 'inductor';
  if (p === 'FB' || p === 'L') return 'ferrite';
  if (p === 'D') {
    if (/TVS|SMAJ|SMBJ|SMCJ|SMF|P6KE|ESD|1\.5KE/.test(text)) return 'tvs';
    if (/LED/.test(text)) return 'led';
    if (/SCHOTTKY|SS[0-9]|BAT[0-9]|MBR|B5[0-9]/.test(text)) return 'schottky';
    if (/ZENER|BZX|MMSZ|1N47/.test(text)) return 'zener';
    return 'diode';
  }
  if (p === 'Q') {
    if (/BJT|MMBT|BC[0-9]|S8050|S8550|2N[0-9]{3,4}$/.test(text)) return 'bjt';
    if (/MOS|IRF|IRL|AO[0-9]|BSS|2N7[0-9]{3}|SI[0-9]|FD[0-9]|CSD/.test(text)) return 'mosfet';
    return 'transistor';
  }
  if (p === 'U' || p === 'IC') {
    if (/插针|插座|连接器|排针|排母|端子|HDR|XH2\.54|XH1\.5|ZH1\.5|SH1\.0|XT60|USB-?C|RJ45/i.test(text)) return 'connector';
    if (/LDO|REG|AMS1117|LM1117|TLV|XC6206|SPX/.test(text)) return 'ldo';
    if (/BUCK|LM2596|MP1584|TPS54|XL4015|SY8/.test(text)) return 'buck';
    if (/BOOST|MT3608|TPS61/.test(text)) return 'boost';
    if (/OPAMP|LM358|TL072|OPA|NE5532|MCP600/.test(text)) return 'opamp';
    if (/CAN|TJA|SN65HVD|MCP2515/.test(text)) return 'can';
    if (/RS485|MAX485|SP3485|MAX3485/.test(text)) return 'rs485';
    if (/STM32|ESP32|GD32|AT32|MSP430|PIC|AVR|RP2040|CH32/.test(text)) return 'mcu';
    if (/OPT|PC817|TLP|EL817|6N137/.test(text)) return 'optocoupler';
    return 'ic';
  }
  if (p === 'LED') return 'led';
  if (p === 'J' || p === 'P' || p === 'CN' || p === 'H' || p === 'XH' || p === 'PH') return 'connector';
  if (p === 'K' || p === 'RL' || p === 'RELAY') return 'relay';
  if (p === 'Y' || p === 'X' || p === 'XTAL') return 'crystal';
  if (p === 'F' || p === 'FU') return 'fuse';
  if (p === 'RV' || p === 'MOV') return 'varistor';
  if (p === 'FB') return 'ferrite';
  if (p === 'SW' || p === 'S') return 'switch';
  if (p === 'LS' || p === 'SP' || p === 'BZ') return 'buzzer';
  if (p === 'M' || p === 'MOTOR') return 'motor';
  if (p === 'TP') return 'testpoint';
  return 'other';
}

function parsePartText(part) {
  const text = [part.value, part.comment, part.name, part.partType].filter(Boolean).join(' ');
  return parseComponentText(text);
}

class Design {
  constructor({ project, netlist, bom, livePcb, constraints }) {
    this.project = project;
    this.constraints = constraints || {};
    this.ambient = constraints.ambient || {};
    this.diagnostics = [...(project.diagnostics || [])];
    this.rails = new Map();
    this.parts = new Map();
    this.nets = new Map();
    this.board = this.buildBoard(livePcb);
    this.buildParts(netlist, bom);
    this.buildNets(netlist);
    this.buildRails();
    this.buildInterfaces();
  }

  buildBoard(livePcb) {
    const off = this.project.pcb;
    const b = {
      layers: livePcb?.layerCount || off?.copperLayers || 2,
      width: off?.board?.width || null,
      height: off?.board?.height || null,
      widthMm: off?.board?.widthMm || null,
      heightMm: off?.board?.heightMm || null,
      copperOz: this.constraints.board?.copper_oz || 1,
      thicknessMm: this.constraints.board?.thickness_mm || 1.6,
      tracks: off?.tracks || [],
      vias: off?.vias || [],
      pads: off?.pads || [],
      components: off?.components || [],
      stackup: livePcb?.stack || null
    };
    return b;
  }

  buildParts(netlist, bom) {
    const bomByRef = new Map();
    for (const row of bom || []) {
      for (const ref of row.designators || []) bomByRef.set(ref, row);
    }
    const netParts = netlist?.parts || [];
    const allRefs = new Set([...netParts.map((p) => p.ref), ...bomByRef.keys()]);
    for (const c of this.project.schematic.components) {
      if (c.ref) allRefs.add(c.ref);
    }
    for (const ref of allRefs) {
      const np = netParts.find((p) => p.ref === ref) || {};
      const row = bomByRef.get(ref) || {};
      const sc = this.project.schematic.components.find((c) => c.ref === ref) || {};
      const value = cleanValue(row.value) || cleanValue(row.comment) || cleanValue(sc.name) ||
        cleanValue(sc.value) || cleanValue(sc.attrs?.Value) || cleanValue(sc.otherProperty?.Value) || cleanValue(np.value) || '';
      const deviceDesc = sc.deviceDescription || '';
      const mpn = row.mpn || sc.otherProperty?.['Manufacturer Part'] || sc.attrs?.['Manufacturer Part'] ||
        sc.deviceMpn || sc.deviceTitle || (looksLikeMpn(np.partType) ? np.partType : '') || '';
      const part = {
        ref,
        value,
        declaredValue: value,
        deviceValue: sc.deviceMpn || '',
        deviceMpn: sc.deviceMpn || null,
        comment: cleanValue(row.comment) || deviceDesc,
        mpn,
        footprint: row.footprint || sc.footprint || np.footprint || '',
        partType: np.partType || sc.deviceMpn || sc.name || '',
        name: sc.name || '',
        symbolUuid: sc.symbolUuid || null,
        deviceUuid: sc.deviceUuid || null,
        category: 'other',
        props: { ...(sc.otherProperty || {}), ...(sc.attrs || {}) },
        pins: {},
        pinNames: {},
        pinTypes: {},
        sheet: sc.sheet || null,
        x: sc.x, y: sc.y,
        dnp: sc.addIntoBom === false || sc.addIntoPcb === false,
        parsed: {}
      };
      part.category = inferCategory(part);
      const declared = parsePartText(part);
      const device = parseDeviceDescription(deviceDesc);
      const merged = { ...declared };
      for (const [k, v] of Object.entries(device)) {
        if (typeof v === 'number' && Number.isFinite(v)) merged[k] = v;
        else if (k === 'dielectric' && v) merged[k] = v;
      }
      part.declaredParsed = declared;
      part.parsed = merged;
      // Sanity limits: a 0603 package size parsed as a capacitance is not 603 F.
      if (part.category === 'capacitor' && (part.parsed.value > 0.1 || part.parsed.value < 1e-13)) part.parsed.value = NaN;
      if (part.category === 'resistor' && (part.parsed.value > 1e9 || part.parsed.value < 1e-4)) part.parsed.value = NaN;
      if (part.category === 'inductor' && (part.parsed.value > 10 || part.parsed.value < 1e-9)) part.parsed.value = NaN;
      if (part.category === 'capacitor' && part.declaredParsed.value > 0.1) part.declaredParsed.value = NaN;
      this.parts.set(ref, part);
    }

    // Pin -> net from the authoritative netlist; fall back to offline tracing.
    const netMap = new Map();
    for (const net of netlist?.nets || []) {
      for (const m of net.members) {
        if (!this.parts.has(m.ref)) continue;
        const part = this.parts.get(m.ref);
        part.pins[m.pin] = net.name;
        if (m.pinName) {
          const raw = String(m.pinName).trim();
          // EasyEDA Protel netlist writes "<symbol>-<pin>": strip the symbol prefix.
          const dash = raw.lastIndexOf('-');
          part.pinNames[m.pin] = dash > 0 ? raw.slice(dash + 1) : raw;
        }
        if (m.pinType) part.pinTypes[m.pin] = m.pinType;
        netMap.set(`${m.ref}.${m.pin}`, net.name);
      }
    }
    for (const c of this.project.schematic.components) {
      if (!c.ref || !this.parts.has(c.ref)) continue;
      const part = this.parts.get(c.ref);
      for (const p of c.pins || []) {
        if (p.net && part.pins[p.num] == null) part.pins[p.num] = p.net;
        if (p.name && !part.pinNames[p.num]) part.pinNames[p.num] = p.name;
      }
    }
    for (const comp of this.project.pcb?.components || []) {
      if (!comp.ref || !this.parts.has(comp.ref)) continue;
      for (const pad of this.project.pcb.pads.filter((x) => x.ref === comp.ref)) {
        if (pad.net && this.parts.get(comp.ref).pins[pad.num] == null) {
          this.parts.get(comp.ref).pins[pad.num] = pad.net;
        }
      }
    }
  }

  buildNets(netlist) {
    const map = new Map();
    const add = (name, ref, pin) => {
      if (!name) return;
      if (!map.has(name)) map.set(name, { name, pins: [], isPower: false, inferredRail: null });
      const n = map.get(name);
      if (!n.pins.some((x) => x.ref === ref && x.pin === pin)) n.pins.push({ ref, pin });
    };
    for (const net of netlist?.nets || []) {
      for (const m of net.members) add(net.name, m.ref, m.pin);
    }
    for (const [net, pins] of Object.entries(this.project.schematic.nets || {})) {
      for (const p of pins) add(net, p.ref, p.pin);
    }
    for (const part of this.parts.values()) {
      for (const [pin, net] of Object.entries(part.pins)) add(net, part.ref, pin);
    }
    for (const [name, n] of map) {
      const rail = inferRailFromName(name);
      if (rail) { n.isPower = true; n.inferredRail = rail; }
      if (/^(GND|AGND|DGND|PGND|SGND|VSS)/i.test(name)) n.isGround = true;
    }
    this.nets = map;
  }

  buildRails() {
    const given = this.constraints.rails || [];
    for (const r of given) {
      const rail = {
        net: r.net, nominal: r.nominal, min: r.min ?? r.nominal, max: r.max ?? r.nominal,
        maxCurrent: r.max_current ?? r.maxCurrent ?? null,
        rippleMv: r.ripple_mv ?? null,
        source: r.source || 'constraints',
        specified: true
      };
      this.rails.set(r.net, rail);
    }
    for (const [name, n] of this.nets) {
      if (!n.isPower || name.startsWith('GND') || this.rails.has(name)) continue;
      if (n.inferredRail) {
        this.rails.set(name, { ...n.inferredRail, net: name, source: 'inferred', specified: false });
      }
    }
    // Ground rails exist but are not voltage rails.
    for (const [name, n] of this.nets) {
      if (n.isGround) this.rails.set(name, { net: name, nominal: 0, min: 0, max: 0, ground: true, specified: true });
    }
  }

  buildInterfaces() {
    this.interfaces = (this.constraints.interfaces || []).map((i) => ({ ...i }));
  }

  rail(net) {
    if (!net) return null;
    if (this.rails.has(net)) return this.rails.get(net);
    const inf = inferRailFromName(net);
    if (inf) return { ...inf, net, source: 'inferred', specified: false };
    return null;
  }

  /** Worst-case voltage range on a net, from constraints or inference. */
  voltageRange(net) {
    const r = this.rail(net);
    if (!r) return null;
    return { min: r.min ?? r.nominal, max: r.max ?? r.nominal, nominal: r.nominal };
  }

  partsOfCategory(...cats) {
    return [...this.parts.values()].filter((p) => cats.includes(p.category) && !p.dnp);
  }

  pinsOnNet(net) {
    return this.nets.get(net)?.pins || [];
  }

  netsOf(ref) {
    const p = this.parts.get(ref);
    return p ? Object.values(p.pins) : [];
  }

  pinNet(ref, ...pins) {
    const p = this.parts.get(ref);
    if (!p) return null;
    for (const n of pins) if (p.pins[String(n)]) return p.pins[String(n)];
    return null;
  }

  partsBetween(netA, netB) {
    return [...this.parts.values()].filter((p) => {
      const nets = Object.values(p.pins);
      return nets.includes(netA) && nets.includes(netB);
    });
  }

  powerPinsOf(ref) {
    const p = this.parts.get(ref);
    if (!p) return [];
    return Object.entries(p.pins).filter(([, net]) => this.rail(net) && this.rail(net).nominal > 0);
  }

  capsNear(ref, net) {
    // Capacitors with a pin on the same rail, sorted by board distance to ref.
    const p = this.parts.get(ref);
    const caps = this.partsOfCategory('capacitor');
    return caps.filter((c) => Object.values(c.pins).includes(net));
  }
}

function cleanValue(v) {
  if (v == null) return '';
  const s = String(v).trim();
  if (/^(RES|CAP|LED|CTRL|CONN|IC|IND|DIODE|TRANSISTOR)$/i.test(s)) return '';
  return s;
}

function looksLikeMpn(s) {
  if (!s) return false;
  return /^[A-Z0-9][A-Z0-9._\/-]{3,}$/.test(s) && /[0-9]/.test(s);
}

function buildDesign({ projectPath, netlist, bom, livePcb, constraints }) {
  const project = loadProject(projectPath);
  return new Design({ project, netlist, bom, livePcb, constraints });
}

/** Build a Design from an already parsed board (e.g. one .eprj2 board). */
function buildDesignFromBoard(name, board, constraints) {
  const project = {
    name,
    root: '',
    indexFile: '',
    schematic: board.schematic,
    pcb: board.pcb,
    diagnostics: board.diagnostics || []
  };
  return new Design({ project, netlist: null, bom: null, livePcb: null, constraints });
}

module.exports = { Design, buildDesign, buildDesignFromBoard, inferRailFromName, inferCategory, refPrefix, parsePartText, SIZE_POWER };
