declare module "qrcode-terminal" {
  interface QrCodeTerminal {
    generate(
      text: string,
      options?: { small?: boolean },
      callback?: (qrcode: string) => void,
    ): void
  }
  const qrcode: QrCodeTerminal
  export default qrcode
}
