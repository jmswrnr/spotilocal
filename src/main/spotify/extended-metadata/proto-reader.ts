const MAX_PROTO_DEPTH = 32
const utf8Decoder = new TextDecoder('utf-8')

export class ProtoDecodeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProtoDecodeError'
  }
}

export class ProtoReader {
  private pos: number
  private readonly end: number
  private readonly view: DataView

  constructor(
    private readonly buf: Uint8Array,
    start = 0,
    end = buf.byteLength,
    private readonly depth = 0
  ) {
    if (start < 0 || end < start || end > buf.byteLength) {
      throw new ProtoDecodeError('Invalid ProtoReader bounds')
    }
    this.pos = start
    this.end = end
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  }

  hasMore(): boolean {
    return this.pos < this.end
  }

  readTag(): { fieldNumber: number; wireType: number } | null {
    if (this.pos >= this.end) {
      return null
    }
    const raw = this.readUint32()
    const fieldNumber = raw >>> 3
    const wireType = raw & 7
    if (fieldNumber <= 0) {
      throw new ProtoDecodeError(`Invalid protobuf field number: ${fieldNumber}`)
    }
    return { fieldNumber, wireType }
  }

  readVarintBigInt(): bigint {
    let result = 0n
    let shift = 0n
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) {
        throw new ProtoDecodeError('Truncated varint')
      }
      const byte = this.buf[this.pos++]
      result |= BigInt(byte & 0x7f) << shift
      if ((byte & 0x80) === 0) {
        return result
      }
      shift += 7n
    }
    throw new ProtoDecodeError('Varint exceeds 10 bytes')
  }

  readUint32(): number {
    let result = 0
    let shift = 0
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) {
        throw new ProtoDecodeError('Truncated varint')
      }
      const byte = this.buf[this.pos++]
      if (i < 5) {
        result = (result | ((byte & 0x7f) << shift)) >>> 0
        shift += 7
      }
      if ((byte & 0x80) === 0) {
        return result >>> 0
      }
    }
    throw new ProtoDecodeError('Varint exceeds 10 bytes')
  }

  readInt32(): number {
    return this.readUint32() | 0
  }

  readSint32(): number {
    const v = this.readUint32()
    return (v >>> 1) ^ -(v & 1)
  }

  readInt64Number(): number {
    const raw = this.readVarintBigInt()
    // Interpret as two's-complement 64-bit signed integer.
    const signed = raw >= 0x8000000000000000n ? raw - 0x10000000000000000n : raw
    return Number(signed)
  }

  readBool(): boolean {
    return this.readVarintBigInt() !== 0n
  }

  readFloat32(): number {
    if (this.pos + 4 > this.end) {
      throw new ProtoDecodeError('Truncated fixed32/float32')
    }
    const val = this.view.getFloat32(this.pos, true)
    this.pos += 4
    return val
  }

  readFloat64(): number {
    if (this.pos + 8 > this.end) {
      throw new ProtoDecodeError('Truncated fixed64/float64')
    }
    const val = this.view.getFloat64(this.pos, true)
    this.pos += 8
    return val
  }

  readBytes(): Uint8Array {
    const len = this.readInt32()
    if (len < 0 || this.pos + len > this.end) {
      throw new ProtoDecodeError(`Invalid length-delimited field size: ${len}`)
    }
    const slice = this.buf.subarray(this.pos, this.pos + len)
    this.pos += len
    return slice
  }

  readString(): string {
    return utf8Decoder.decode(this.readBytes())
  }

  readSubReader(): ProtoReader {
    if (this.depth >= MAX_PROTO_DEPTH) {
      throw new ProtoDecodeError('Maximum protobuf nesting depth exceeded')
    }
    const len = this.readInt32()
    if (len < 0 || this.pos + len > this.end) {
      throw new ProtoDecodeError(`Invalid submessage length: ${len}`)
    }
    const start = this.pos
    this.pos += len
    return new ProtoReader(this.buf, start, start + len, this.depth + 1)
  }

  readPackedInt32s(out: number[]): void {
    const sub = this.readSubReader()
    while (sub.hasMore()) {
      out.push(sub.readInt32())
    }
  }

  skipField(wireType: number): void {
    switch (wireType) {
      case 0:
        this.readVarintBigInt()
        return
      case 1:
        if (this.pos + 8 > this.end) {
          throw new ProtoDecodeError('Truncated 64-bit field')
        }
        this.pos += 8
        return
      case 2: {
        const len = this.readInt32()
        if (len < 0 || this.pos + len > this.end) {
          throw new ProtoDecodeError(`Invalid length-delimited skip size: ${len}`)
        }
        this.pos += len
        return
      }
      case 3: {
        if (this.depth >= MAX_PROTO_DEPTH) {
          throw new ProtoDecodeError('Maximum protobuf group nesting depth exceeded')
        }
        // Skip deprecated start-group until matching end-group (wireType 4).
        let nestedDepth = 1
        while (this.hasMore() && nestedDepth > 0) {
          const tag = this.readTag()
          if (!tag) break
          if (tag.wireType === 3) {
            nestedDepth += 1
            if (this.depth + nestedDepth > MAX_PROTO_DEPTH) {
              throw new ProtoDecodeError('Maximum protobuf group nesting depth exceeded')
            }
          } else if (tag.wireType === 4) {
            nestedDepth -= 1
          } else {
            this.skipField(tag.wireType)
          }
        }
        if (nestedDepth > 0) {
          throw new ProtoDecodeError('Unterminated protobuf group')
        }
        return
      }
      case 5:
        if (this.pos + 4 > this.end) {
          throw new ProtoDecodeError('Truncated 32-bit field')
        }
        this.pos += 4
        return
      default:
        throw new ProtoDecodeError(`Unsupported protobuf wire type: ${wireType}`)
    }
  }
}
