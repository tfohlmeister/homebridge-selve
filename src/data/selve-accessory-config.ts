import { AccessoryConfig } from "homebridge";

export interface SelveAcessoryConfig extends AccessoryConfig {
  device: number;
  enableVentilation?: boolean;
  showIntermediate1?: boolean;
  intermediate1Name?: string;
  showIntermediate2?: boolean;
  intermediate2Name?: string;
  showStop?: boolean;
  stopName?: string;
}
