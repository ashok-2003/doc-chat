/** The PDF needs a password to open. */
export class EncryptedPdfError extends Error {
  override name = "EncryptedPdfError";
}

/** The bytes cannot be parsed as the file type they claim to be. */
export class CorruptFileError extends Error {
  override name = "CorruptFileError";
}
