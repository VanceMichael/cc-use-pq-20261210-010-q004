import { FormatError } from "../wire/bytes.js";
import { decodeFrame } from "../wire/frame.js";
import { issue } from "../records/codec.js";
import type { Record, Shift } from "../records/model.js";
import { ContinuityProof, MAX_ENTRIES_PER_SHIFT } from "./proof.js";
import { WorkRegister } from "../register/ledger.js";

export class ShiftIssuer {
  private readonly proof = new ContinuityProof();
  private readonly register: WorkRegister;
  private sequence = 1;
  private stage: "new" | "open" | "sealed" = "new";

  constructor(readonly machine: number, readonly work: Shift, readonly lane = 1) {
    if (!Number.isInteger(lane) || lane < 1 || lane > 0xffffffff) {
      throw new FormatError("LANE", "线路编号超出范围");
    }
    this.register = new WorkRegister(work);
  }

  start(revision: 1 | 2 | 3): Uint8Array {
    if (this.stage !== "new") {
      throw new FormatError("ISSUER_OPEN", "本册已开启");
    }
    this.checkRevision(revision);
    const output = this.append(this.work, revision);
    this.stage = "open";
    return output;
  }

  write(value: Exclude<Record, { kind: "shift" | "seal" }>, revision: 1 | 2 | 3): Uint8Array {
    if (this.stage !== "open") {
      throw new FormatError("ISSUER_CLOSED", "只允许向未封作业册签发凭证");
    }
    if (this.proof.count >= MAX_ENTRIES_PER_SHIFT) {
      throw new FormatError("ENTRY_LIMIT", "本册凭证数超限");
    }
    this.checkRevision(revision);
    const bytes = issue(value, this.machine, this.sequence, revision, this.lane);
    const receipt = { revision, sequence: this.sequence, span: { start: 0, end: bytes.length } };
    if (value.kind === "job" || value.kind === "correction") {
      this.register.set(value, receipt);
    } else if (value.kind === "void") {
      this.register.cancel(value, receipt);
    }
    this.commit(bytes);
    return bytes;
  }

  seal(revision: 1 | 2 | 3): Uint8Array {
    if (this.stage !== "open") {
      throw new FormatError("ISSUER_CLOSED", "没有可封册的作业");
    }
    this.checkRevision(revision);
    const value = { kind: "seal", count: this.proof.count, proof: this.proof.snapshot() } as const;
    const output = issue(value, this.machine, this.sequence, revision, this.lane);
    this.stage = "sealed";
    return output;
  }

  private checkRevision(revision: 1 | 2 | 3): void {
    if (revision !== 3 && this.lane !== 1) {
      throw new FormatError("LANE_REVISION", "旧版凭证帧不能携带线路编号");
    }
  }

  private append(value: Shift, revision: 1 | 2 | 3): Uint8Array {
    const bytes = issue(value, this.machine, this.sequence, revision, this.lane);
    this.commit(bytes);
    return bytes;
  }

  private commit(bytes: Uint8Array): void {
    this.proof.append(decodeFrame(bytes));
    this.sequence++;
  }
}
