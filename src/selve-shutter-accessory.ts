import {
  type PlatformAccessory,
  type CharacteristicValue,
  type HAP,
  type Logging,
  type Service,
} from "homebridge";
import { CommeoState, HomebridgeStatusState } from "./data/commeo-state.js";
import { SelveAcessoryConfig } from "./data/selve-accessory-config.js";
import { SupersededCommandError, USBRfService } from "./util/usb-rf.service.js";

function ignoreSuperseded(error: unknown): void {
  if (!(error instanceof SupersededCommandError)) {
    throw error;
  }
}

export class SelveShutter {
  private readonly log: Logging;
  name: string;

  private readonly usbService: USBRfService;
  private readonly informationService: Service;
  private readonly shutterService: Service;
  private readonly intermediate1SwitchService: Service;
  private readonly intermediate2SwitchService: Service;
  private readonly stopSwitchService: Service;
  private readonly device: number;
  private state: CommeoState;
  private services: Array<Service>;
  private targetPosition = 100;
  private confirmedTarget = 100;
  private stateKnown = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryDelayMs = 1000;
  private updatePending = false;
  private stopped = false;
  private targetRevision = 0;

  constructor(hap: HAP, log: Logging, config: SelveAcessoryConfig, usbService: USBRfService, accessory: PlatformAccessory) {
    this.log = log;
    this.name = config.name;
    this.device = config.device;
    this.usbService = usbService;

    this.state = new CommeoState();

    this.shutterService = accessory.getService(hap.Service.WindowCovering)
      ?? accessory.addService(new hap.Service.WindowCovering(this.name));
    this.informationService = accessory.getService(hap.Service.AccessoryInformation)!;

    const button = (subtype: string, suffix: string, customName?: string): Service => {
      const { Name, ConfiguredName } = hap.Characteristic;
      const label = typeof customName === "string" && customName.length <= 64 ? customName.trim() : "";
      const name = label || `${this.name} ${suffix}`;
      const service = accessory.getServiceById(hap.Service.Switch, subtype)
        ?? new hap.Service.Switch(name, subtype);
      const previous = service.displayName;
      service.displayName = name;
      service.updateCharacteristic(Name, name);

      // Preserve names edited in Home when the plugin's suggested name changes.
      if (service.testCharacteristic(ConfiguredName)) {
        const configured = service.getCharacteristic(ConfiguredName);
        if (configured.value === previous) {
          if (label) {
            configured.updateValue(label);
          } else {
            service.removeCharacteristic(configured);
          }
        }
      } else if (label) {
        service.addCharacteristic(ConfiguredName).updateValue(label);
      }
      return service;
    };
    this.intermediate1SwitchService = button("1", "Position 1", config.intermediate1Name);
    this.intermediate2SwitchService = button("2", "Position 2", config.intermediate2Name);
    this.stopSwitchService = button("3", "Stop", config.stopName);

    const requireState = () => {
      if (!this.stateKnown) {
        throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      }
    };
    this.usbService.eventEmitter.on("unavailable", (device?: number) => {
      if (device !== undefined && device !== this.device) {
        return;
      }
      this.stateKnown = false;
      this.shutterService.updateCharacteristic(hap.Characteristic.CurrentPosition,
        new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE));
      // Only a USB outage needs reconnect retries. A motor that exceeded
      // its travel checks recovers on its next event or command.
      if (device === undefined) {
        this.scheduleUpdate();
      }
    });
    this.usbService.eventEmitter.on("stop", (device: number) => {
      if (device === this.device) {
        this.targetRevision++;
        this.confirmedTarget = this.targetPosition = this.state.CurrentPosition;
        this.shutterService.getCharacteristic(hap.Characteristic.TargetPosition).updateValue(this.targetPosition);
      }
    });
    this.usbService.eventEmitter.once("shutdown", () => {
      this.stopped = true;
      clearTimeout(this.retryTimer);
    });

    this.shutterService
      .getCharacteristic(hap.Characteristic.CurrentPosition)
      .onGet(() => { requireState(); return this.state.CurrentPosition; });

    const target = this.shutterService.getCharacteristic(hap.Characteristic.TargetPosition);
    const syncTarget = () => {
      // HAP caches successful writes even while onGet reports No Response.
      if (!this.stopped && target.value !== this.targetPosition) {
        target.updateValue(this.targetPosition);
      }
    };
    target
      .onGet(() => { requireState(); return this.targetPosition; })
      .onSet(async (newPosition: CharacteristicValue) => {
        this.log.info(`[${this.name}] Set new target position to ${newPosition}`);
        const revision = ++this.targetRevision;
        this.targetPosition = Number(newPosition);
        try {
          await this.usbService.sendMovePosition(this.device, this.targetPosition).catch(ignoreSuperseded);
          if (revision === this.targetRevision) {
            this.confirmedTarget = this.targetPosition;
          } else {
            // HAP caches even a superseded write after onSet returns.
            setImmediate(syncTarget);
          }
        } catch (error) {
          if (this.targetRevision === revision) {
            this.targetPosition = this.confirmedTarget;
            syncTarget();
          }
          this.log.warn(`[${this.name}] Move failed:`, String(error));
          throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
      });

    this.shutterService
      .getCharacteristic(hap.Characteristic.PositionState)
      .onGet(() => { requireState(); return this.state.PositionState; });

    this.shutterService
      .getCharacteristic(hap.Characteristic.ObstructionDetected)
      .onGet(() => { requireState(); return this.state.ObstructionDetected; });

    this.intermediate1SwitchService
      .getCharacteristic(hap.Characteristic.On)
      .onGet(() => false)
      .onSet(async (value: CharacteristicValue) => {
        if (!value) {
          return;
        }
        this.log.info(`[${this.name}] Set to move to intermediate position 1`);
        try {
          await this.usbService.sendMoveIntermediatePosition(this.device, 1).catch(ignoreSuperseded);
        } catch (error) {
          this.log.warn(`[${this.name}] Button command failed:`, String(error));
          throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        } finally {
          setTimeout(() => {
            this.intermediate1SwitchService.getCharacteristic(hap.Characteristic.On).updateValue(false);
          }, 500);
        }
      });

    this.intermediate2SwitchService
      .getCharacteristic(hap.Characteristic.On)
      .onGet(() => false)
      .onSet(async (value: CharacteristicValue) => {
        if (!value) {
          return;
        }
        this.log.info(`[${this.name}] Set to move to intermediate position 2`);
        try {
          await this.usbService.sendMoveIntermediatePosition(this.device, 2).catch(ignoreSuperseded);
        } catch (error) {
          this.log.warn(`[${this.name}] Button command failed:`, String(error));
          throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        } finally {
          setTimeout(() => {
            this.intermediate2SwitchService.getCharacteristic(hap.Characteristic.On).updateValue(false);
          }, 500);
        }
      });

    this.stopSwitchService
      .getCharacteristic(hap.Characteristic.On)
      .onGet(() => false)
      .onSet(async (value: CharacteristicValue) => {
        if (!value) {
          return;
        }
        this.log.info(`[${this.name}] Set to stop`);
        try {
          await this.usbService.sendStop(this.device);
        } catch (error) {
          this.log.warn(`[${this.name}] Button command failed:`, String(error));
          throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        } finally {
          setTimeout(() => {
            this.stopSwitchService.getCharacteristic(hap.Characteristic.On).updateValue(false);
          }, 500);
        }
      });

    this.informationService
      .setCharacteristic(hap.Characteristic.Manufacturer, "Selve")
      .setCharacteristic(hap.Characteristic.Model, "Selve")
      .setCharacteristic(hap.Characteristic.SerialNumber, this.name);

    this.usbService.eventEmitter.on(String(this.device), (newState: CommeoState) => {
      this.log.info(`[${this.name}] New state`, newState);
      this.state = newState;
      this.stateKnown = true;
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.retryDelayMs = 1000;

      this.shutterService.getCharacteristic(hap.Characteristic.PositionState).updateValue(this.state.PositionState);
      this.shutterService
        .getCharacteristic(hap.Characteristic.ObstructionDetected)
        .updateValue(this.state.ObstructionDetected);

      const sliderQueued = this.usbService.hasQueuedSlider(this.device);
      const wasMovedFromExternal =
        (this.state.PositionState === HomebridgeStatusState.INCREASING &&
          this.targetPosition <= this.state.CurrentPosition) ||
        (this.state.PositionState === HomebridgeStatusState.DECREASING &&
          this.targetPosition >= this.state.CurrentPosition);

      if (wasMovedFromExternal && !sliderQueued) {
        // Offset the current position so Home shows movement triggered by another remote.
        if (this.state.PositionState === HomebridgeStatusState.INCREASING) {
          this.shutterService
            .getCharacteristic(hap.Characteristic.CurrentPosition)
            .updateValue(Math.max(0, this.state.CurrentPosition - 1));
        } else {
          this.shutterService
            .getCharacteristic(hap.Characteristic.CurrentPosition)
            .updateValue(Math.min(100, this.state.CurrentPosition + 1));
        }
        this.shutterService
          .getCharacteristic(hap.Characteristic.TargetPosition)
          .updateValue(this.state.CurrentPosition);
      } else {
        this.shutterService
          .getCharacteristic(hap.Characteristic.CurrentPosition)
          .updateValue(this.state.CurrentPosition);
      }
      if (this.state.PositionState === HomebridgeStatusState.STOPPED) {
        this.confirmedTarget = this.state.CurrentPosition;
        if (sliderQueued) {
          return;
        }
        this.targetRevision++;
        this.targetPosition = this.state.CurrentPosition;
        this.shutterService
          .getCharacteristic(hap.Characteristic.TargetPosition)
          .updateValue(this.state.CurrentPosition);
      }
    });

    void this.requestUpdate();

    this.services = [
      this.informationService,
      this.shutterService,
      config.showIntermediate1 ? this.intermediate1SwitchService : null,
      config.showIntermediate2 ? this.intermediate2SwitchService : null,
      config.showStop ? this.stopSwitchService : null,
    ].filter((s) => !!s) as Array<Service>;

    for (const service of [...accessory.services]) {
      if (!this.services.includes(service)) {
        accessory.removeService(service);
      }
    }
    for (const service of this.services) {
      if (!accessory.services.includes(service)) {
        accessory.addService(service);
      }
    }

    log.info(`Selve shutter ${this.name} created!`);
  }

  public getServices(): Array<Service> {
    return this.services;
  }

  private scheduleUpdate(): void {
    if (this.stopped || this.stateKnown || this.updatePending || this.retryTimer) {
      return;
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.requestUpdate();
    }, this.retryDelayMs);
    this.retryTimer.unref();
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, 30000);
  }

  private async requestUpdate(): Promise<void> {
    this.updatePending = true;
    try {
      await this.usbService.requestUpdate(this.device);
    } catch {
      // The shared USB service reports the outage once for all shutters.
    } finally {
      this.updatePending = false;
      this.scheduleUpdate();
    }
  }
}
