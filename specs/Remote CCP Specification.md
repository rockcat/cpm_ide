# Remote CCP

Remote CCP is a CP/M application which runs on the traget CP/M device and provides a set of services over the serial line.

On start up it executes:

- BDOS 13 DRV_ALLRESET
- BDOS 12 S_BDOSVER

Return version byte and waits for commands which are sent as short strings:

Command | Description | Action
-|-|- 
Q | Quit to CCP | Return ACK and then quit to CCP
DC | Current Drive | Return current drive letter as a single char then EOT e.g. A\<EOT\>
DL | Drive List | Calls the BIOS SELDSK entry directly for each drive A-P (HL=0000H means the drive doesn't exist) rather than going through BDOS 14, since some BDOS builds print "BDOS ERR ON x: SELECT" and wait for a keypress on a bad drive instead of just returning. Return all valid drives as a string of letters e.g. ABEF\<EOT\>
DR | Read-Only Drive List | Uses BDOS 29 DRV_ROVEC's 16-bit bitmap (bit N set means drive N is read-only) to return all read-only drives as a string of letters, same shape as DL, e.g. BD\<EOT\>
DS\<letter\> | Set Drive | Set to letter using BDOS 14 DRV_SET. Since this can involve real disk I/O (mounting/seeking) that takes a while, an ACK is sent once the select is done - the sender must wait for this before its next command
DG | Disk get | Return current selected disk letter using BDOS 25 DRV_GET
FL | List Files | List file on current drive - Use BDOS 17 F_SFIRST and BDOS 18 F_SNEXT streaming the results as filename\|record count\|filename\|record count\|etc. Record count is 2 hex chars
FG\<filename\> | Get file | Use BDOS 17 F_SFIRST then return file as blocks - each block is encoded as a hex string with a one byte check sum which is sent and a ACK, NAK or ETX is sent back by reciever - NACK means resend, ACK means next block, ETX means abandon transfer. Count errors and send EOT when comoplete or ETX to abandon after too mnay erors
FP\<filename\> | Put file | If file exists it is deleted first using BDOS 19 F_DELETE, then created using BDOS 22 F_MAKE. Since this is real disk I/O and can take a while, an ACK is sent once the file is ready (or ETX if creation failed) - the sender must wait for this before streaming the first block. After that, same block protocol as FG but roles swapped and file is written to disk
V | Version | Return Remote CCP's own version as 3 ASCII chars ("x.y") plus a NUL terminator, e.g. "1.2\0" - not sent by pre-1.2 builds, so the host treats a non-response as older than anything it knows about
CG\<filename\> | Get file (compressed) | Only sent by the host once V has confirmed the device is \>=1.2. Same block-by-block flow as FG (ACK/NAK/ETX mean the same things), but each block is compressed first - see "Block compression" below for the encoding and wire framing
CP\<filename\> | Put file (compressed) | Only sent by the host once V has confirmed the device is \>=1.2. Same flow as FP, but with CG's compressed block framing on the way in - the compressed bytes' own checksum is verified before the block is decompressed, so a NAK can mean either a corrupted transfer or (rarely) a block that decoded to something structurally invalid

## Block compression (CG/CP)

Once the host has confirmed the device's V response is >=1.2, file transfers use CG/CP instead of FG/FP - same per-block ACK/NAK/ETX flow, but each 128-byte (256 hex-char) block is run through a nibble-level LZ77 compressor first. Implementations: [src/remoteCcpCompression.ts](../src/remoteCcpCompression.ts) (host) and remotccp.asm's COMPRESS/DECOMPRESS (device) - the two must stay in lockstep, since neither side hex-encodes its own block before compressing (the device works on DMABUF's nibbles directly via UNPACK/PACK; the host works on the block's own hex-char string).

**Algorithm** - the compressor scans the block's 256 hex characters left to right, at each position searching every earlier position in the *same block* for the longest match (the whole processed-so-far prefix is always in range, since the algorithm's own max offset - 255 - equals one block's hex-char count minus one). A match of 4-63 chars is encoded as 3 bytes; anything shorter is emitted as a single literal byte instead, since a shorter match would cost more than it saves:

- Literal: one byte, the hex digit's value (0-15, top two bits always clear).
- Match: three bytes - `0x40 | length` (length 4-63, so 0x44-0x7F), then the offset's low 6 bits, then its high 2 bits.

Every output byte is therefore < 0x80 by construction, and a block never compresses to more bytes than its 256 input chars (an incompressible block just comes out as 256 literal bytes, one per char).

**Wire framing** - a CG/CP block is: a 4-hex-char length (the compressed byte count, 0-256, sent high byte then low byte - "0100" for the 256-byte worst case), that many raw compressed bytes, then a 2-hex-char checksum of *those compressed bytes* (not of the original 128). The receiver verifies the checksum before attempting to decompress - a corrupted compressed byte could otherwise decode into a match referencing outside the block, so decompression is never attempted against unverified data. Sending the compressed payload as raw bytes rather than hex text is where the size savings come from; only the length and checksum stay hex-encoded, matching FG/FP's existing all-hex framing for those fields.
