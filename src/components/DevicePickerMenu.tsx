import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { DeviceProfile } from "../api";
import { automaticDeviceName } from "../deviceNaming";
import { openQuickSsh, useQuickSshStore } from "../quickSsh";
import { compactDeviceName, deviceDisplayNames } from "../workspacePresentation";
import { ContextMenu, type MenuEntry, type MenuState } from "./ContextMenu";

export type DevicePickerPosition = Omit<MenuState, "entries">;

function connectionDetail(device: DeviceProfile, name: string, t: TFunction): string {
  switch (device.transport) {
    case "ssh":
      return compactDeviceName(automaticDeviceName(device), "ssh") || "SSH";
    case "wsl": {
      const distribution = device.wsl?.distribution;
      const user = device.wsl?.user;
      const target = user && distribution ? `${user}@${distribution}` : distribution;
      return target && target !== name ? `WSL · ${target}` : "WSL";
    }
    case "serial": {
      const port = device.serial?.port;
      return [t("device.serial"), port !== name && port, device.serial?.baud_rate].filter(Boolean).join(" · ");
    }
    case "local": {
      const shell = device.local?.shell;
      return [t("device.local"), shell !== name && shell].filter(Boolean).join(" · ");
    }
  }
}

export function DevicePickerMenu({ position, devices, selectedDeviceId, onSelectDevice, onClose }: {
  position: DevicePickerPosition | null;
  devices: DeviceProfile[];
  selectedDeviceId?: string | null;
  onSelectDevice: (id: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const recent = useQuickSshStore((state) => state.recentAddresses);
  if (!position) return null;

  const selectDevice = (device: DeviceProfile) => onSelectDevice(device.id);
  const names = deviceDisplayNames(devices);
  const entries: MenuEntry[] = devices.map((device) => {
    const label = names.get(device.id) ?? device.name;
    const flags = device.temporary ? ` · ${t("quickSsh.temporary")}` : device.is_default ? t("device.defaultSuffix") : "";
    return {
      label,
      detail: connectionDetail(device, label, t) + flags,
      checked: selectedDeviceId === undefined ? undefined : device.id === selectedDeviceId,
      onSelect: () => selectDevice(device),
    };
  });
  if (devices.length) entries.push("separator");
  entries.push({ label: `${t("quickSsh.title")}…`, onSelect: () => openQuickSsh(selectDevice) });
  entries.push(...recent.map((address) => ({ label: address, onSelect: () => openQuickSsh(selectDevice, address) })));

  const label = t(selectedDeviceId === undefined ? "console.chooseTerminalDevice" : "run.selectDeviceAria");
  return createPortal(<ContextMenu menu={{ ...position, entries }} className="device-picker-menu" label={label} closeOnTab onClose={onClose} />, document.body);
}
