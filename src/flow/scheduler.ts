/**
 * Souběh volání nástrojů uvnitř <flow>. Flow smí pouštět volání paralelně (`Promise.all`);
 * scheduler je pustí souběžně, pokud si nepřekážejí, jinak je seřadí podle pořadí, v jakém je kód
 * zavolal (FIFO). Volání, které kód čeká jedno po druhém, běží stejně jako dřív.
 *
 * Každé volání nese nároky {key, group}: dva nároky na stejný klíč si překážejí, když mají různou
 * skupinu. Sdílená skupina (např. „r“ = čtení) tedy pustí víc volání najednou, jedinečná skupina
 * (výhradní přístup) jen jedno.
 *
 * - read/exists souboru: sdílené čtení cesty – víc čtení téhož souboru najednou, ne souběžně se zápisem
 * - write/edit/remove/move: výhradně cesta (obě u move) + sdílené „zápisy“ na celém workspace
 * - run: sdílené „příkazy“ na celém workspace – příkazy běží souběžně spolu, ale ne se zápisy
 *   (build nebo testy nevidí napůl zapsané soubory a zápis nečeká na konec cizího příkazu uprostřed)
 * - ls/glob/grep/diagnostics/bundle: bez nároků
 */

export interface Claim {
  key: string;
  group: string;
}

const WORKSPACE = "\u0000workspace";

interface Entry {
  claims: Claim[];
  start?: () => void;
}

export class FlowScheduler {
  private readonly active = new Set<Entry>();
  private readonly queue: Entry[] = [];
  private seq = 0;
  /** nejvyšší počet volání, která běžela současně (pro stopu a testy) */
  peak = 0;

  constructor(private readonly maxActive = 8) {}

  /** Nároky volání nástroje `name` s argumenty `args`. */
  claims(name: string, args: unknown[]): Claim[] {
    const path = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? normalizeKey(v) : undefined);
    const own = () => `x${++this.seq}`;
    switch (name) {
      case "read":
      case "exists": {
        const p = path(args[0]);
        return p ? [{ key: p, group: "r" }] : [];
      }
      case "write":
      case "edit":
      case "remove": {
        const p = path(args[0]);
        return [...(p ? [{ key: p, group: own() }] : []), { key: WORKSPACE, group: "w" }];
      }
      case "move": {
        const keys = [path(args[0]), path(args[1])].filter((k): k is string => !!k);
        return [...keys.map((key) => ({ key, group: own() })), { key: WORKSPACE, group: "w" }];
      }
      case "run":
        return [{ key: WORKSPACE, group: "run" }];
      default:
        return [];
    }
  }

  /** Spustí `fn`, až to nároky dovolí; pořadí čekajících je FIFO. */
  async run<T>(claims: Claim[], fn: () => Promise<T>): Promise<T> {
    const entry: Entry = { claims };
    await new Promise<void>((resolve) => {
      entry.start = resolve;
      this.queue.push(entry);
      this.pump();
    });
    try {
      return await fn();
    } finally {
      this.active.delete(entry);
      this.pump();
    }
  }

  private pump(): void {
    const waiting: Entry[] = [];
    for (const e of [...this.queue]) {
      if (this.active.size >= this.maxActive) break;
      const blocked = [...this.active].some((a) => conflicts(a.claims, e.claims)) || waiting.some((w) => conflicts(w.claims, e.claims));
      if (blocked) {
        waiting.push(e);
        continue;
      }
      this.queue.splice(this.queue.indexOf(e), 1);
      this.active.add(e);
      this.peak = Math.max(this.peak, this.active.size);
      e.start?.();
    }
  }
}

function conflicts(a: Claim[], b: Claim[]): boolean {
  return a.some((x) => b.some((y) => x.key === y.key && x.group !== y.group));
}

/** Klíč cesty: lomítka, bez „./“ a koncového lomítka, bez ohledu na velikost písmen (Windows). */
export function normalizeKey(p: string): string {
  return p
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}
