import { FaCheckCircle } from 'react-icons/fa'
import { TokenDeviceT, pinnedDeviceDetail, pinnedDeviceLabel } from '@/utils/tokens'

/**
 * A token list's mark for a token that only works from one device (DPoP): a tick, the device's
 * name, and the rest of what is known about the device on hover.
 */
export function PinnedDevice({ device }: { device: TokenDeviceT }) {
  return (
    <div
      className="flex items-center gap-1 whitespace-nowrap text-xs text-neutral-500"
      title={pinnedDeviceDetail(device)}
      data-testid="pinned-device"
    >
      <FaCheckCircle aria-hidden="true" className="shrink-0 text-emerald-500" />
      {pinnedDeviceLabel(device)} (DPoP)
    </div>
  )
}
