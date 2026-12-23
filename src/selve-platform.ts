import {
  type API,
  type DynamicPlatformPlugin,
  type Logging,
  type PlatformAccessory,
} from 'homebridge';
import { SelveAcessoryConfig } from './data/selve-accessory-config.js';
import { SelvePlatformConfig } from './data/selve-platform-config.js';
import { SelveShutter } from './selve-shutter-accessory.js';
import { USBRfService } from './util/usb-rf.service.js';
import { isIntermediate, Ventilation, VENTILATION_PRESET } from './util/ventilation.js';

export const PLUGIN_NAME = 'homebridge-selve';
export const PLATFORM_NAME = 'selve';

export class SelvePlatform implements DynamicPlatformPlugin {
  private readonly accessories = new Map<string, PlatformAccessory>();
  private usbService?: USBRfService;
  private stopped = false;
  private launched = false;

  constructor(
    private readonly log: Logging,
    private readonly config: SelvePlatformConfig,
    private readonly api: API,
  ) {
    api.on('shutdown', () => {
      this.stopped = true;
      this.usbService?.shutdown();
    });
    api.on('didFinishLaunching', () => {
      if (this.stopped || this.launched) {
        return;
      }
      this.launched = true;
      try {
        this.initialize();
      } catch (error) {
        this.usbService?.shutdown();
        for (const accessory of this.accessories.values()) {
          this.markUnavailable(accessory);
        }
        this.log.error('Unable to initialize Selve:', String(error));
      }
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory);
    this.markUnavailable(accessory);
  }

  private markUnavailable(accessory: PlatformAccessory): void {
    const { Characteristic, HAPStatus, HapStatusError, Service } = this.api.hap;
    const unavailable = () => { throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE); };
    for (const service of accessory.services) {
      if (service.UUID === Service.WindowCovering.UUID) {
        for (const type of [Characteristic.CurrentPosition, Characteristic.TargetPosition,
          Characteristic.PositionState, Characteristic.ObstructionDetected]) {
          service.getCharacteristic(type).onGet(unavailable);
        }
        service.getCharacteristic(Characteristic.TargetPosition).onSet(unavailable);
        service.updateCharacteristic(Characteristic.CurrentPosition, new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
      } else if (service.UUID === Service.Switch.UUID) {
        service.getCharacteristic(Characteristic.On).onGet(unavailable).onSet(unavailable);
      }
    }
  }

  private initialize(): void {
    if (Number(process.versions.node.split('.')[0]) === 26 && !this.api.versionGreaterOrEqual('2.3.0')) {
      this.log.error('Selve on Node.js 26 requires Homebridge 2.3.0 or newer; upgrade Homebridge or use Node.js 24.');
      return;
    }
    // Config UI X omits empty arrays. Only infer deletion for a complete Selve form.
    let entries = this.config?.shutters;
    if (entries === undefined && typeof this.config?.name === 'string' && this.config.name.trim()
      && (this.config.platform === PLATFORM_NAME || this.config.platform === `${PLUGIN_NAME}.${PLATFORM_NAME}`)) {
      entries = [];
    }
    if (typeof this.config?.usbPort !== 'string' || !this.config.usbPort.trim() || !Array.isArray(entries)) {
      this.log.warn('Selve is inactive: configure usbPort and a shutters array. Cached accessories are retained.');
      return;
    }
    const names = new Set<string>();
    const ventilationEnabled = new Map<number, boolean>();
    const shutters: SelveAcessoryConfig[] = [];
    let hasInvalidEntries = false;
    for (const [index, shutter] of entries.entries()) {
      const validName = typeof shutter?.name === 'string' && shutter.name.trim().length > 0;
      const validDevice = Number.isInteger(shutter?.device) && shutter.device >= 0 && shutter.device <= 63;
      const label = `shutters[${index}]${validName ? ` (${JSON.stringify(shutter.name)})` : ''}`;
      if (!validName || !validDevice) {
        hasInvalidEntries = true;
        const reason = !validName ? 'name must be a non-empty string' : 'device must be an integer from 0 to 63';
        this.log.error(`Skipping ${label}: ${reason}. Valid shutters will run; cached accessories will not be removed until settings are corrected.`);
        continue;
      }

      // The legacy loader published only the first valid shutter for each name.
      if (names.has(shutter.name)) {
        hasInvalidEntries = true;
        this.log.error(`Skipping ${label}: duplicate name. Keeping the first valid entry and retaining cached accessories.`);
        continue;
      }
      names.add(shutter.name);
      if (shutter.enableVentilation !== undefined && typeof shutter.enableVentilation !== 'boolean') {
        this.log.warn(`${label}: enableVentilation must be a boolean. Calibration disabled for this motor.`);
      }
      const enabled = shutter.enableVentilation === true;
      const previous = ventilationEnabled.get(shutter.device);
      if (previous !== undefined) {
        this.log.warn(`${label} shares device ID ${shutter.device} with another shutter. Both tiles control the same motor.`);
        if (previous !== enabled) {
          this.log.warn(`Ventilation disabled for device ${shutter.device}. Enable it on every tile for this motor.`);
        }
      }
      ventilationEnabled.set(shutter.device, enabled && previous !== false);

      const normalized = {...shutter};
      for (const option of ['showIntermediate1', 'showIntermediate2', 'showStop'] as const) {
        if (shutter[option] !== undefined && typeof shutter[option] !== 'boolean') {
          this.log.warn(`${label}: ${option} must be a boolean; preserving the legacy ${shutter[option] ? 'enabled' : 'disabled'} behavior. Use true or false in the configuration.`);
        }
        normalized[option] = Boolean(shutter[option]);
      }
      shutters.push(normalized);
    }

    const configured = new Set<string>();
    const additions: PlatformAccessory[] = [];
    const updates: PlatformAccessory[] = [];
    const byDevice = new Map<number, PlatformAccessory[]>();
    if (shutters.length > 0) {
      this.usbService = new USBRfService(this.log, this.config.usbPort);
    }
    for (const shutter of shutters) {
      // Homebridge's static-platform loader uses `${platformIdentifier}:${name}`.
      // Keep that exact identity, including the qualified alias if present in config.
      const uuid = this.api.hap.uuid.generate(`${this.config.platform || PLATFORM_NAME}:${shutter.name}`);
      configured.add(uuid);
      const cached = this.accessories.get(uuid);
      const accessory = cached ?? new this.api.platformAccessory(shutter.name, uuid);
      if (ventilationEnabled.get(shutter.device)) {
        byDevice.set(shutter.device, [...(byDevice.get(shutter.device) ?? []), accessory]);
      }
      new SelveShutter(this.api.hap, this.log, shutter, this.usbService!, accessory);
      if (cached) {
        updates.push(accessory);
      } else {
        additions.push(accessory);
      }
    }
    this.configureVentilation(byDevice);
    if (updates.length > 0) {
      this.api.updatePlatformAccessories(updates);
    }
    // Free slots for replacements on a full bridge, but never prune against a partial configuration.
    const removed = hasInvalidEntries ? [] : [...this.accessories.values()].filter(accessory => !configured.has(accessory.UUID));
    if (removed.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, removed);
      for (const accessory of removed) {
        this.accessories.delete(accessory.UUID);
      }
    }
    if (additions.length > 0) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, additions);
      for (const accessory of additions) {
        this.accessories.set(accessory.UUID, accessory);
      }
    }
    this.log.info(`Finished initializing ${configured.size} shutter(s)!`);
  }

  private configureVentilation(byDevice: Map<number, PlatformAccessory[]>): void {
    const {ventilationPercent: percent = 10} = this.config;
    if (!this.usbService) {
      return;
    }
    if (!Number.isInteger(percent) || percent < 1 || percent > 99) {
      this.log.warn('Ignoring ventilationPercent. Set an integer from 1 to 99 to enable ventilation.');
      return;
    }
    for (const [device, tiles] of byDevice) {
      const saved = tiles.map(tile => tile.context.ventilation)
        .find(entry => entry?.device === device && entry.preset === VENTILATION_PRESET && isIntermediate(entry.position));
      const cache = (position: number) => {
        for (const tile of tiles) {
          tile.context.ventilation = {device, preset: VENTILATION_PRESET, position};
        }
      };
      if (saved) {
        cache(saved.position);
      }
      this.usbService.setVentilation(device, new Ventilation(percent, saved?.position, position => {
        cache(position);
        this.api.updatePlatformAccessories(tiles);
        this.log.info(`Learned ventilation for device ${device} at ${position} (${percent}% in Home).`);
      }));
    }
  }
}
