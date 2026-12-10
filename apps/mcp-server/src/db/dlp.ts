export interface DlpViolation {
  rule: string;
  reason: string;
}

const SECRET_RULES: Array<{ rule: string; regex: RegExp; reason: string }> = [
  {
    rule: "private_key_pem",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    reason: "Private key PEM block detected",
  },
  {
    rule: "openai_like_key",
    regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/,
    reason: "API secret key pattern (sk-...) detected",
  },
  {
    rule: "github_token",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
    reason: "GitHub token pattern detected",
  },
  {
    rule: "aws_access_key",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    reason: "AWS access key ID pattern detected",
  },
  {
    rule: "google_api_key",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/,
    reason: "Google API key pattern detected",
  },
  {
    rule: "cosense_pat",
    regex: /\bpat_[A-Za-z0-9_-]{16,}\b/,
    reason: "Cosense Personal Access Token pattern detected",
  },
  {
    rule: "gateway_vm_token",
    regex: /\bcmcp_vm_[A-Za-z0-9_-]{16,}\b/,
    reason: "Gateway VM token pattern detected",
  },
  {
    rule: "gateway_clipper_token",
    regex: /\bcmcp_clip_[A-Za-z0-9_-]{16,}\b/,
    reason: "Gateway Clipper token pattern detected",
  },
  {
    rule: "slack_token",
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
    reason: "Slack token pattern detected",
  },
  {
    rule: "jwt_token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
    reason: "JWT token detected",
  },
  {
    rule: "email_address",
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
    reason: "Email address detected in public write payload",
  },
  {
    rule: "jp_phone_number",
    regex: /\b0(?:[789]0|50)-\d{4}-\d{4}\b|\b0\d{1,4}-\d{1,4}-\d{4}\b/,
    reason: "Phone number pattern detected in public write payload",
  },
];

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function hasCreditCardNumber(text: string): boolean {
  const candidates = text.match(/(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g);
  if (!candidates) return false;
  for (const raw of candidates) {
    const digits = raw.replace(/[ -]/g, "");
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) {
      return true;
    }
  }
  return false;
}

/**
 * Lightweight DLP heuristic check before publishing content to a public Cosense project.
 */
export function scanPublicWritePayload(title: string, body: string): DlpViolation | null {
  const combined = `${title}\n${body}`;
  for (const rule of SECRET_RULES) {
    if (rule.regex.test(combined)) {
      return { rule: rule.rule, reason: rule.reason };
    }
  }
  if (hasCreditCardNumber(combined)) {
    return {
      rule: "credit_card_number",
      reason: "Potential credit card number detected (Luhn match)",
    };
  }
  return null;
}
