/**
 * Metrics in the Prometheus text format. Small on purpose: counters, gauges
 * and histograms with a fixed set of label names, and no dependency.
 *
 * Labels must come from code (route patterns, reasons, pool names), never from
 * a client, and never identify a tenant or a subject: that would grow without
 * limit and would show one customer's activity to whoever reads the metrics.
 * A metric refuses new series beyond MAX_SERIES, so a mistake costs a missing
 * series, not the memory of the process.
 */
export type Labels = Readonly<Record<string, string>>;

export const MAX_SERIES = 2_000;
const NAME = /^[a-z_][a-z0-9_]*$/;
const FORBIDDEN_LABEL = /tenant|subject|user|email|ip|request_id/;

interface Series {
  readonly labels: string;
  value: number;
  buckets?: number[];
  count?: number;
}

abstract class Metric {
  readonly name: string;
  readonly help: string;
  readonly labelNames: readonly string[];
  readonly series = new Map<string, Series>();
  readonly #onDrop: (name: string) => void;

  constructor(name: string, help: string, labelNames: readonly string[], onDrop: (name: string) => void) {
    for (const n of [name, ...labelNames]) if (!NAME.test(n)) throw new Error(`invalid metric or label name "${n}"`);
    const bad = labelNames.find((n) => FORBIDDEN_LABEL.test(n));
    if (bad) throw new Error(`label "${bad}" could identify a tenant or a person; metrics must not`);
    this.name = name;
    this.help = help;
    this.labelNames = labelNames;
    this.#onDrop = onDrop;
  }

  abstract readonly type: 'counter' | 'gauge' | 'histogram';
  abstract render(): string[];

  protected at(labels: Labels): Series | null {
    const key = this.labelNames.map((n) => `${n}="${escapeLabel(labels[n] ?? '')}"`).join(',');
    let s = this.series.get(key);
    if (!s) {
      if (this.series.size >= MAX_SERIES) {
        this.#onDrop(this.name);
        return null;
      }
      s = { labels: key, value: 0 };
      this.series.set(key, s);
    }
    return s;
  }
}

const escapeLabel = (v: string): string => v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
const line = (name: string, labels: string, value: number): string => `${name}${labels ? `{${labels}}` : ''} ${value}`;

export class Counter extends Metric {
  readonly type = 'counter';
  inc(labels: Labels = {}, by = 1): void {
    const s = this.at(labels);
    if (s) s.value += by;
  }
  render(): string[] {
    return [...this.series.values()].map((s) => line(this.name, s.labels, s.value));
  }
}

export class Gauge extends Metric {
  readonly type = 'gauge';
  set(value: number, labels: Labels = {}): void {
    const s = this.at(labels);
    if (s) s.value = value;
  }
  render(): string[] {
    return [...this.series.values()].map((s) => line(this.name, s.labels, s.value));
  }
}

export const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30] as const;

export class Histogram extends Metric {
  readonly type = 'histogram';
  observe(value: number, labels: Labels = {}): void {
    const s = this.at(labels);
    if (!s) return;
    s.buckets ??= DURATION_BUCKETS.map(() => 0);
    s.count = (s.count ?? 0) + 1;
    s.value += value;
    const i = DURATION_BUCKETS.findIndex((le) => value <= le);
    if (i >= 0) s.buckets[i]! += 1;
  }
  render(): string[] {
    return [...this.series.values()].flatMap((s) => {
      let sum = 0;
      const prefix = s.labels ? `${s.labels},` : '';
      return [
        ...DURATION_BUCKETS.map((le, i) => line(`${this.name}_bucket`, `${prefix}le="${le}"`, (sum += s.buckets?.[i] ?? 0))),
        line(`${this.name}_bucket`, `${prefix}le="+Inf"`, s.count ?? 0),
        line(`${this.name}_sum`, s.labels, s.value),
        line(`${this.name}_count`, s.labels, s.count ?? 0),
      ];
    });
  }
}

export class MetricsRegistry {
  readonly #metrics = new Map<string, Metric>();
  readonly #collectors: (() => void | Promise<void>)[] = [];
  readonly #dropped: Counter;

  constructor() {
    this.#dropped = this.counter('tenentis_metrics_dropped_series_total', 'Series refused because a metric reached its limit', ['metric']);
  }

  counter(name: string, help: string, labelNames: readonly string[] = []): Counter {
    return this.#add(new Counter(name, help, labelNames, this.#drop));
  }
  gauge(name: string, help: string, labelNames: readonly string[] = []): Gauge {
    return this.#add(new Gauge(name, help, labelNames, this.#drop));
  }
  histogram(name: string, help: string, labelNames: readonly string[] = []): Histogram {
    return this.#add(new Histogram(name, help, labelNames, this.#drop));
  }

  /** Runs before each render, for values that are read rather than counted. */
  onCollect(collector: () => void | Promise<void>): void {
    this.#collectors.push(collector);
  }

  async render(): Promise<string> {
    // One failing collector must not hide the other metrics.
    await Promise.allSettled(this.#collectors.map(async (collect) => collect()));
    return [...this.#metrics.values()]
      .map((m) => [`# HELP ${m.name} ${m.help}`, `# TYPE ${m.name} ${m.type}`, ...m.render()].join('\n'))
      .join('\n')
      .concat('\n');
  }

  readonly #drop = (metric: string): void => this.#dropped?.inc({ metric });

  #add<M extends Metric>(metric: M): M {
    if (this.#metrics.has(metric.name)) throw new Error(`metric "${metric.name}" already exists`);
    this.#metrics.set(metric.name, metric);
    return metric;
  }
}
