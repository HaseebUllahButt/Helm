import { q, forgetSeen } from './db.js';
import { forgetPasskey } from './passkeys.js';
import { dropPhone } from './phone-control.js';

/**
 * Delete all that this hub keeps for a removed member. A removal comes from
 * this hub's own list, the command line or another machine: each of them
 * must end here, or the removed device keeps its phone name and passkey.
 */
export function forgetDevice(network, id) {
  dropPhone(network, id);
  forgetSeen(id);
  q.pushDeleteDevice.run(id);
  forgetPasskey.run(network, id);
}
