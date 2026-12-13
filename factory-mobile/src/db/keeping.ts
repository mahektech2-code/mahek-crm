import { useStore } from "../state/store";
import { keep } from "./keep";

/**
 * Every change is kept from the moment the bundle loads. Not from the first
 * screen: the background sender changes the queue with no screen drawn, and a
 * job it sent has to be marked sent on the disk too.
 */
useStore.subscribe(keep);
