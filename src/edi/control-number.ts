import { ControlNumberProvider } from "application/ports";

export class TimestampControlNumberProvider implements ControlNumberProvider {
  next(_shipmentId: string): number {
    return Math.floor(Date.now() / 1000) % 1000000000;
  }
}

export class FixedControlNumberProvider implements ControlNumberProvider {
  constructor(private value: number = 123456789) {}
  next(_shipmentId: string): number {
    return this.value;
  }
}
