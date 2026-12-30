declare module "qrcode" {
  interface ToFileOptions {
    width?: number
    margin?: number
    errorCorrectionLevel?: "L" | "M" | "Q" | "H"
  }
  const QRCode: {
    toFile(path: string, text: string, options?: ToFileOptions): Promise<void>
  }
  export default QRCode
}
