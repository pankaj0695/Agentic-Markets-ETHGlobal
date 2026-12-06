// Markers written by the recorder: seconds from the start of each recording for every action and job state.
import happyCustomer from "../public/rec/happy-customer.markers.json";
import landing from "../public/rec/landing.markers.json";
import proof from "../public/rec/proof.markers.json";
import rejectCustomer from "../public/rec/reject-customer.markers.json";
import rejectOperator from "../public/rec/reject-operator.markers.json";
import settleOperator from "../public/rec/settle-operator.markers.json";

type Marker = { at: number; label: string };

const lookup = (name: string, ms: Marker[]) => (label: string) => {
  const hit = ms.find((m) => m.label === label);
  if (!hit) throw new Error(`no marker "${label}" in ${name}`);
  return hit.at;
};

export const HC = lookup("happy-customer", happyCustomer);
export const LA = lookup("landing", landing);
export const PR = lookup("proof", proof);
export const RC = lookup("reject-customer", rejectCustomer);
export const SO = lookup("settle-operator", settleOperator);
export const RO = lookup("reject-operator", rejectOperator);
