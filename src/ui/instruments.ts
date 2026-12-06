/**
 * The instrument panel: eleven canvases, eleven gauges, one source of numbers.
 *
 * The panel owns its canvases and nothing else. It is handed flight data and
 * draws; it never decides what the aircraft is doing, never guesses a value and
 * never shows a needle that the simulation did not move. That is the whole
 * difference between an instrument panel and a picture of one.
 */

import { INSTRUMENTS, PANEL_REPAINT_INTERVAL_S, type GaugeInput } from './gauges';
import type { QualityLevel } from '../game/settings';

/** One canvas and the name printed under it. */
interface Tile {
  key: string;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null;
  width: number;
  height: number;
}

export class InstrumentPanel {
  private readonly host: HTMLElement;
  private readonly tiles: Tile[] = [];
  private quality: QualityLevel = 'high';
  private sinceRepaint = Infinity;
  private disposed = false;
  private readonly onResize = () => this.measure();

  constructor(host: HTMLElement) {
    this.host = host;
    this.host.classList.add('panel-grid');
    for (const instrument of INSTRUMENTS) {
      const tile = document.createElement('div');
      tile.className = 'gauge' + ('wide' in instrument && instrument.wide ? ' gauge--wide' : '');
      if ('cols' in instrument && instrument.cols) {
        // How many of the panel's six columns this tile takes. The stylesheet
        // spans by this number, so the rows fill instead of leaving holes.
        tile.style.setProperty('--span', String(instrument.cols));
      }
      const canvas = document.createElement('canvas');
      canvas.className = 'gauge__canvas';
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', instrument.label);
      const name = document.createElement('span');
      name.className = 'gauge__name';
      name.textContent = instrument.label;
      tile.append(canvas, name);
      this.host.append(tile);
      this.tiles.push({ key: instrument.key, canvas, ctx: null, width: 0, height: 0 });
    }
    window.addEventListener('resize', this.onResize);
    this.measure();
  }

  setQuality(quality: QualityLevel): void {
    this.quality = quality;
    this.sinceRepaint = Infinity;
  }

  get visible(): boolean {
    return !this.host.hidden;
  }

  setVisible(visible: boolean): void {
    this.host.hidden = !visible;
    if (visible) this.measure();
  }

  /**
   * Repaint if enough time has passed for the current quality setting.
   *
   * Gauges do not need sixty frames a second to be honest, and eleven canvases at
   * sixty hertz is a real cost on a machine that is already working hard. The
   * numbers underneath are still simulated every physics step; only the drawing
   * is throttled.
   */
  update(input: GaugeInput, dt: number): void {
    if (this.disposed || this.host.hidden) return;
    this.sinceRepaint += dt;
    if (this.sinceRepaint < PANEL_REPAINT_INTERVAL_S[this.quality]) return;
    this.sinceRepaint = 0;
    this.paint(input);
  }

  /** Repaint immediately, ignoring the throttle. Used when the panel appears. */
  paint(input: GaugeInput): void {
    if (this.disposed) return;
    for (let i = 0; i < this.tiles.length; i++) {
      const tile = this.tiles[i];
      const instrument = INSTRUMENTS[i];
      if (!tile.ctx || tile.width < 8 || tile.height < 8) continue;
      tile.ctx.clearRect(0, 0, tile.width, tile.height);
      instrument.draw(tile.ctx, tile.width, tile.height, input);
    }
  }

  /** Match every canvas backing store to its CSS box at the current pixel ratio. */
  measure(): void {
    if (this.disposed) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    for (const tile of this.tiles) {
      const width = tile.canvas.clientWidth;
      const height = tile.canvas.clientHeight;
      if (width === tile.width && height === tile.height && tile.canvas.width === Math.round(width * dpr)) continue;
      tile.width = width;
      tile.height = height;
      tile.canvas.width = Math.max(1, Math.round(width * dpr));
      tile.canvas.height = Math.max(1, Math.round(height * dpr));
      const ctx = tile.canvas.getContext('2d');
      if (!ctx) {
        tile.ctx = null;
        continue;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      tile.ctx = ctx;
    }
  }

  dispose(): void {
    this.disposed = true;
    window.removeEventListener('resize', this.onResize);
    this.host.textContent = '';
    this.tiles.length = 0;
  }
}