import { PlatformConfig } from "homebridge";
import { SelveAcessoryConfig } from "./selve-accessory-config.js";

export interface SelvePlatformConfig extends PlatformConfig {
  usbPort?: string;
  ventilationPercent?: number;
  shutters?: Array<SelveAcessoryConfig>;
}
