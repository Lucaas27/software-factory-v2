/** What the form sends for the App Store Connect key: the apps expect the .p8 file as base64. */
export function appStoreKeyValue(input: string): string {
  const text = input.trim();

  if (!text.startsWith("-----BEGIN")) {
    // Already base64, as before; a copy from a terminal may have wrapped it across lines.
    return text.replace(/\s+/g, "");
  }

  // The file ends with a newline; a paste usually loses it, so it is put back.
  const file = `${text.replace(/\r\n?/g, "\n")}\n`;

  return btoa(file);
}

export type ReviewContact = { firstName: string; lastName: string; phone: string; email: string };

/** The review contact as the JSON the apps read, or null while a field is missing. */
export function reviewContactValue(fields: ReviewContact): string | null {
  const contact = {
    firstName: fields.firstName.trim(),
    lastName: fields.lastName.trim(),
    phone: fields.phone.trim(),
    email: fields.email.trim(),
  };

  if (Object.values(contact).some((part) => part === "") || !contact.email.includes("@")) {
    return null;
  }

  return JSON.stringify(contact);
}
