// The kinds of address send.to can hold. Each send backend says which kind it delivers to, so
// send.to takes a phone number for a texting backend and an email address for an email backend.
export const RECIPIENT_KINDS = {
  phone: {
    sends: 'text messages',
    example: '+15551234567',
    describe: 'a phone number like +15551234567',
    // E.164, or 10 digits for a US number.
    isValid(to) {
      const digits = to.replace(/[\s().-]/g, '');
      return /^\+[1-9]\d{6,14}$/.test(digits) || /^\d{10}$/.test(digits);
    },
  },
  email: {
    sends: 'email',
    example: 'you@example.com',
    describe: 'an email address like you@example.com',
    // One address. Loose on purpose: the email service has the final say.
    isValid(to) {
      return /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>.]+$/.test(to);
    },
  },
};

export function recipientKind(backend) {
  const kind = RECIPIENT_KINDS[backend.recipient];
  if (!kind) {
    throw new Error(`Send backend ${backend.name} has an unknown recipient kind: ${backend.recipient}`);
  }
  return kind;
}

// Why `to` can't be this backend's recipient, or null if it can. A backend's own
// validateRecipient can narrow the kind's rule further.
export function recipientProblem(backend, to) {
  const kind = recipientKind(backend);
  if (!kind.isValid(String(to ?? '').trim())) {
    return `${backend.name} sends ${kind.sends}, so use ${kind.describe}.`;
  }
  return backend.validateRecipient?.(to) ?? null;
}
