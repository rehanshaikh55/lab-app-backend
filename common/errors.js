export class DomainError extends Error {
  // `extensions` are extra RFC 7807 members merged into the body (e.g. `missing` for
  // ONBOARDING_INCOMPLETE). They can never override the standard members.
  constructor(code, status, detail, instance = '/', extensions = undefined) {
    super(detail);
    this.code = code;
    this.statusCode = status;
    this.detail = detail;
    this.instance = instance;
    this.extensions = extensions;
  }

  toRFC7807() {
    return {
      ...this.extensions,
      type: `https://labzy.in/errors/${this.code}`,
      title: this.code.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
      status: this.statusCode,
      detail: this.detail,
      instance: this.instance,
    };
  }
}

export const Errors = {
  SLOT_UNAVAILABLE: (detail, instance) =>
    new DomainError('SLOT_UNAVAILABLE', 409, detail || 'Slot is unavailable', instance),
  BOOKING_NOT_FOUND: (instance) =>
    new DomainError('BOOKING_NOT_FOUND', 404, 'Booking not found or access denied', instance),
  INVALID_BOOKING_TRANSITION: (detail) =>
    new DomainError('INVALID_BOOKING_TRANSITION', 409, detail || 'Invalid booking state transition'),
  PAYMENT_FAILED: (detail) =>
    new DomainError('PAYMENT_FAILED', 402, detail || 'Payment failed'),
  REPORT_ACCESS_DENIED: () =>
    new DomainError('REPORT_ACCESS_DENIED', 403, 'Not authorized for this report'),
  LAB_CLOSED: (detail) =>
    new DomainError('LAB_CLOSED', 422, detail || 'Lab is not open at the requested time'),
  ASSISTANT_UNAVAILABLE: () =>
    new DomainError('ASSISTANT_UNAVAILABLE', 409, 'No available assistant'),
  WEBHOOK_SIGNATURE_INVALID: () =>
    new DomainError('WEBHOOK_SIGNATURE_INVALID', 401, 'HMAC signature mismatch'),
  INVALID_SUBSCRIPTION_STATE: (detail) =>
    new DomainError('INVALID_SUBSCRIPTION_STATE', 409, detail || 'Invalid subscription state transition'),
  FILE_TOO_LARGE: () =>
    new DomainError('FILE_TOO_LARGE', 413, 'Upload exceeds 10MB limit'),
  INVALID_FILE_TYPE: (detail) =>
    new DomainError('INVALID_FILE_TYPE', 415, detail || 'Only PDF accepted for reports'),
  NOT_FOUND: (resource, instance) =>
    new DomainError('NOT_FOUND', 404, `${resource || 'Resource'} not found`, instance),
  LAB_NOT_FOUND: (instance) =>
    new DomainError('LAB_NOT_FOUND', 404, 'Lab not found or access denied', instance),
  LAB_SELECTION_REQUIRED: () =>
    new DomainError('LAB_SELECTION_REQUIRED', 400, 'You manage more than one lab: send the X-Lab-Id header to choose one'),
  UNAUTHORIZED: () =>
    new DomainError('UNAUTHORIZED', 401, 'Authentication required'),
  // Same message for unknown email and wrong password, so login can't be used
  // to discover which emails have accounts.
  INVALID_CREDENTIALS: () =>
    new DomainError('INVALID_CREDENTIALS', 401, 'Incorrect email or password'),
  FORBIDDEN: () =>
    new DomainError('FORBIDDEN', 403, 'Insufficient permissions'),
  CONFLICT: (detail) =>
    new DomainError('CONFLICT', 409, detail || 'Conflict'),
  VALIDATION_ERROR: (detail) =>
    new DomainError('VALIDATION_ERROR', 400, detail || 'Validation error'),
  // Its own code: the patient app replaces VALIDATION_ERROR details with generic copy.
  ADDRESS_REQUIRED: () =>
    new DomainError('ADDRESS_REQUIRED', 400, 'Choose a collection address for home collection'),
  SERVICE_UNAVAILABLE: (detail) =>
    new DomainError('SERVICE_UNAVAILABLE', 503, detail || 'Service unavailable'),
  RESCHEDULE_CUTOFF_PASSED: (detail) =>
    new DomainError('RESCHEDULE_CUTOFF_PASSED', 409, detail || 'Reschedule cutoff passed'),
  RESCHEDULE_LIMIT_REACHED: (detail) =>
    new DomainError('RESCHEDULE_LIMIT_REACHED', 409, detail || 'No more reschedules allowed'),
  COUPON_INVALID: (detail) =>
    new DomainError('COUPON_INVALID', 400, detail || 'Coupon is not valid'),
  LAB_NOT_ACCEPTING_BOOKINGS: (detail) =>
    new DomainError('LAB_NOT_ACCEPTING_BOOKINGS', 409, detail || 'This lab is not accepting bookings right now'),
  PAYMENT_METHOD_UNAVAILABLE: (detail) =>
    new DomainError('PAYMENT_METHOD_UNAVAILABLE', 409, detail || 'This payment method is not available'),
  LAB_UNDER_REVIEW: () =>
    new DomainError('LAB_UNDER_REVIEW', 409, "Your lab is under review. You can edit it again once we've finished."),
  INVALID_PRICE: (detail) =>
    new DomainError('INVALID_PRICE', 400, detail || 'Price must be a whole number above zero, and the MRP can not be lower than the price'),
  TEMPLATE_TESTS_MISSING: (missing) =>
    new DomainError('TEMPLATE_TESTS_MISSING', 422, `Add these tests to your lab first: ${missing.join(', ')}`, '/partner/package-templates', { missing }),
  ONBOARDING_INCOMPLETE: (missing) =>
    new DomainError('ONBOARDING_INCOMPLETE', 422, `Complete these before submitting: ${missing.join(', ')}`, '/partner/lab/submit', { missing }),
  CANCELLATION_FEE_APPLICABLE: (detail) =>
    new DomainError('CANCELLATION_FEE_APPLICABLE', 200, detail || 'Cancellation fee applies'),
};
