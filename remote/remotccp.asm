;==============================================================
;  Remote CCP - see specs/Remote CCP Specification.md
;==============================================================
;A minimal CP/M 2.2 service that answers short text commands over
;the console (the same serial line used for interactive typing)
;and performs disk/file operations on the host's behalf.
;
;Deliberately uses BDOS function 6 (Direct Console I/O) for all
;I/O rather than XMODEM.asm's configurable direct-port system -
;this protocol is command/line and hex-text oriented (like typing
;at the CCP), not a raw binary block transfer, so the standard
;console path is simple, small, and already proven reliable by
;every other command this whole toolchain sends to the CCP.
;
;----------------------------------------------------------------
;Wire format decisions not nailed down by the spec text:
;
;- Every command is a line terminated by CR (matching how the CCP
;  itself is driven).
;
;- FG/FP block encoding: 256 uppercase hex chars for the 128 data
;  bytes, followed by 2 more hex chars for a one-byte sum-mod-256
;  checksum (258 hex chars per block, all-hex framing rather than
;  mixing in a raw checksum byte).
;
;- FL's record-count field is 2 hex chars (matching the FG/FP hex
;  framing) rather than a raw byte - a raw 128 (0FFh's neighbour
;  isn't the issue here, but staying all-hex keeps every field in
;  a text stream self-consistent for whatever parses it).
;
;- FL does not trim trailing space padding from the 8.3 name -
;  fields are sent fixed-width (8 chars, '.', 3 chars, '|') to
;  keep the code small; the host trims if it wants to.
;
;- Directory/disk-select "does this drive exist" check (DL) calls
;  the BIOS's SELDSK entry directly for each of A-P, rather than
;  going through BDOS function 14 (Select Disk) - some BDOS builds
;  print "BDOS ERR ON x: SELECT" and wait for a keypress on a bad
;  drive number instead of just returning, which would hang DL
;  until a key arrived on the console. SELDSK returning HL=0000H
;  for a nonexistent drive is part of the standard BIOS interface
;  itself (see the CP/M 2.2 Alteration Guide), so this sidesteps
;  BDOS's own error handling entirely and works the same way across
;  virtually every CP/M 2.2 BIOS.
;==============================================================

	org 100h

;----------------------
;BDOS entry point & functions (named to match the spec)
;----------------------
BDOS		equ	0005h

C_WRITE		equ	2	;E=char to send
C_DIRIO		equ	6	;E=0FFh: poll input (A=0 if none); else output E
S_BDOSVER	equ	12	;returns version in L
DRV_ALLRESET	equ	13
DRV_SET		equ	14	;E=drive 0-15
F_OPEN		equ	15	;DE=FCB
F_CLOSE		equ	16	;DE=FCB
F_SFIRST	equ	17	;DE=FCB
F_SNEXT		equ	18	;DE=FCB
F_DELETE	equ	19	;DE=FCB
F_READ		equ	20	;DE=FCB, A=0 ok/1=EOF
F_WRITE		equ	21	;DE=FCB, A=0 ok
F_MAKE		equ	22	;DE=FCB
DRV_GET		equ	25	;returns drive 0-15 in A
F_DMAOFF	equ	26	;DE=DMA address
DRV_ROVEC	equ 29  ;returns bitmap of read-only drives

CR	equ	0Dh
ACK	equ	06h
NAK	equ	15h
ETX	equ	03h
EOT	equ	04h

;Offset of the SELDSK entry within the 17-entry BIOS jump table
;(BOOT, WBOOT, CONST, CONIN, CONOUT, LIST, PUNCH, READER, HOME,
;SELDSK, ...) - fixed by the standard CP/M 2.2 BIOS layout.
SELDSK_OFS	equ	27

MAXERR	equ	10	;retries before FG/FP/CG/CP give up on a block

;CP/CG's compressed block encoding (see COMPRESS's header comment) -
;every output byte fits in 7 bits: a match's marker byte is
;MATCH_MARKER|length (length 4-62, so 44h-7Eh), a literal is a bare
;nibble value (0-15). 62, not the 63 that would otherwise fit in the
;marker byte's low 6 bits, so byte value 7Fh (MATCH_MARKER|63) never
;occurs anywhere in a compressed stream - CG_SEND/CP_LENCHAR need that
;one spare 7-bit value to stand in for a real 00h on the wire (see
;CG_SEND's comment on why 00h itself can't be sent as-is).
MAX_MATCH_LEN	equ	62
MIN_MATCH_LEN	equ	4
MATCH_MARKER	equ	40h

;==============================================================
;Startup: reset disks, report BDOS version, then serve commands.
;
;DRV_ALLRESET reselects drive A: as a documented side effect, which
;would silently undo whatever drive the host had already selected
;via the CCP before launching this program (e.g. "E:" then
;REMOTCCP) - the current drive is saved beforehand and restored
;after so a launch on a non-A drive doesn't desync from it before
;the command loop even starts.
;==============================================================
START:
	ld	(OLD_SP),sp	

	ld	c,DRV_GET
	call	BDOS
	ld	e,a
	push	de
	ld	c,DRV_ALLRESET
	call	BDOS
	pop	de
	ld	c,DRV_SET
	call	BDOS
	ld	c,S_BDOSVER
	call	BDOS
	ld	a,l
	call	SNDBYT

;The warm-boot vector at 0001H points at the BIOS jump table's
;second entry (BOOT is the first, at BIOSBASE+0) - subtracting 3
;gives the table's start, needed to reach SELDSK directly for DL.
	ld	hl,(1)
	ld	de,3
	or	a
	sbc	hl,de
	ld	(BIOSBASE),hl

;--------------------------------------------------------------
;Main command loop - read a CR-terminated line, dispatch on its
;first (and where needed second) byte.
;--------------------------------------------------------------
MLOOP:	call	RDLINE
	ld	hl,CMDBUF
	ld	a,(hl)
	cp  'V'
	jp	z,DO_VER
	cp	'Q'
	jp	z,DOQUIT
	cp	'D'
	jp	z,DO_D
	cp	'F'
	jp	z,DO_F
	cp	'C'
	jp	z,DO_C
	jp	MLOOP		;unrecognised - ignore, wait for next line

DO_VER:
	ld	hl,VERSION
	call	SNDSTR
	jp	MLOOP

DOQUIT:
	ld	a,ACK
	call	SNDBYT
	; saving SP fails
	; ld	sp,(OLD_SP)	;restore the original stack pointer (if the host
	; ret				; back to ccp no reboot
	jp	0		;back to CCP (warm boot)

DO_D:	inc	hl
	ld	a,(hl)
	cp	'C'
	jp	z,DO_DC
	cp	'G'
	jp	z,DO_DG
	cp	'L'
	jp	z,DO_DL
	cp	'R'
	jp	z,DO_DR
	cp	'S'
	jp	z,DO_DS
	jp	MLOOP

DO_F:	inc	hl
	ld	a,(hl)
	cp	'L'
	jp	z,DO_FL
	cp	'G'
	jp	z,DO_FG
	cp	'P'
	jp	z,DO_FP
	jp	MLOOP

;CG/CP - compressed counterparts of FG/FP, only sent by the host
;once V has confirmed this build is >=1.2 (see specs/Remote CCP
;Specification.md).
DO_C:	inc	hl
	ld	a,(hl)
	cp	'G'
	jp	z,DO_CG
	cp	'P'
	jp	z,DO_CP
	jp	MLOOP

;--------------------------------------------------------------
;DC - current drive, as a letter, then EOT
;--------------------------------------------------------------
DO_DC:	ld	c,DRV_GET
	call	BDOS
	add	a,'A'
	call	SNDBYT
	ld	a,EOT
	call	SNDBYT
	jp	MLOOP

;--------------------------------------------------------------
;DG - current drive, as a letter (no terminator)
;--------------------------------------------------------------
DO_DG:	ld	c,DRV_GET
	call	BDOS
	add	a,'A'
	call	SNDBYT
	jp	MLOOP

;--------------------------------------------------------------
;DS<letter> - set drive. DRV_SET can involve real disk I/O
;(mounting/seeking) that takes a while, so an ACK is sent once it's
;done - the host must wait for it before sending its next command,
;rather than guessing how long the select takes and racing it.
;
;A DRV_GET is issued (and discarded) between DRV_SET and the ACK
;rather than sending the ACK straight after DRV_SET returns - on
;real hardware, a console-output call placed immediately after a
;real disk select has been observed to silently lose its output
;(the select itself still takes effect, but no ACK byte ever
;reaches the host), while DRV_SET followed by any other BDOS call
;before touching the console has not shown this. DL's own per-drive
;loop happens to have this shape already (DRV_SET, DRV_GET, then
;SNDBYT only on a match), which is likely why it's never hit this.
;--------------------------------------------------------------
DO_DS:	inc	hl
	ld	a,(hl)
	sub	'A'
	ld	e,a
	ld	c,DRV_SET
	call	BDOS
	ld	c,DRV_GET
	call	BDOS
	ld	a,ACK
	call	SNDBYT
	jp	MLOOP

;--------------------------------------------------------------
;DL - drive list: call the BIOS's SELDSK entry directly for each
;of A-P and keep only the ones where it returns a non-zero DPH
;address (HL=0000H means the drive doesn't exist) - see the header
;comment for why this goes straight to the BIOS instead of through
;BDOS function 14.
;
;Probing the drives that DON'T exist (B-P on a single-drive
;system) has been observed leaving BDOS's own directory-search
;state confused afterward - F_SFIRST/F_SNEXT (used by FL) started
;returning "no files" on a drive verified moments later, via DIR,
;to have plenty. Restoring the original drive via BDOS 14 alone
;(DRV_SET) wasn't enough to repair this; re-asserting it via
;SELDSK itself first, immediately before the DRV_SET restore, was
;- fltest.asm's DL+DS+FL reproduction confirmed both halves are
;needed on real hardware that hit this.
;--------------------------------------------------------------
DO_DL:	ld	c,DRV_GET
	call	BDOS
	ld	(ORIGDRV),a
	xor	a
	ld	(DRVIDX),a
DSC_LP:	ld	a,(DRVIDX)
	ld	c,a		;C = drive number for SELDSK
	ld	hl,(BIOSBASE)
	ld	de,SELDSK_OFS
	add	hl,de		;HL -> SELDSK's jump-table entry
	ld	de,0		;E=0: tell the BIOS to re-verify the media
	call	CALLHL		;-> HL = DPH address, or 0000H if no such drive
	ld	a,h
	or	l
	jp	z,DSC_NEXT
	ld	a,(DRVIDX)
	add	a,'A'
	call	SNDBYT
DSC_NEXT:	ld	a,(DRVIDX)
	inc	a
	ld	(DRVIDX),a
	cp	16
	jp	c,DSC_LP

	;Re-assert the original drive via SELDSK itself before the
	;BDOS 14 restore below - see the comment above DO_DL.
	ld	a,(ORIGDRV)
	ld	c,a
	ld	hl,(BIOSBASE)
	ld	de,SELDSK_OFS
	add	hl,de
	ld	de,0
	call	CALLHL

	ld	a,(ORIGDRV)
	ld	e,a
	ld	c,DRV_SET
	call	BDOS
	ld	a,EOT
	call	SNDBYT
	jp	MLOOP

;--------------------------------------------------------------
;DR - read-only drive list: BDOS 29 DRV_ROVEC returns a 16-bit
;bitmap in HL, bit N set means drive N (A=0) is read-only. Walked
;bit-by-bit (bit 0 of L first, then the pair shifted right so the
;next drive's bit lands in the same place) rather than tested
;directly, since Z80 has no "test bit N of a runtime-computed
;position" instruction - same letters-then-EOT shape as DL.
;--------------------------------------------------------------
DO_DR:	ld	c,DRV_ROVEC
	call	BDOS
	xor	a
	ld	(DRVIDX),a
DR_LP:	ld	a,l
	and	1
	jp	z,DR_NEXT
	ld	a,(DRVIDX)
	add	a,'A'
	call	SNDBYT
DR_NEXT:	srl	h		;shift the 16-bit HL right by 1 (logical):
	rr	l		;H's vacated bit0 carries into L's new bit7
	ld	a,(DRVIDX)
	inc	a
	ld	(DRVIDX),a
	cp	16
	jp	c,DR_LP
	ld	a,EOT
	call	SNDBYT
	jp	MLOOP

;--------------------------------------------------------------
;FL - list files: filename '.' ext '|' record-count(raw byte) '|'
;repeated for every directory entry, then EOT.
;--------------------------------------------------------------
DO_FL:	ld	de,DMABUF
	ld	c,F_DMAOFF
	call	BDOS
	call	FL_WILD
	ld	de,XFCB
	ld	c,F_SFIRST
	call	BDOS
	jp	FL_CHECK
FL_NEXT:	ld	de,XFCB
	ld	c,F_SNEXT
	call	BDOS
FL_CHECK:	cp	0FFh
	jp	z,FL_DONE
	call	FL_ENTRY
	jp	FL_NEXT
FL_DONE:	ld	a,EOT
	call	SNDBYT
	jp	MLOOP

;fills XFCB with a "match everything" wildcard pattern: '?' in every name
;and extension byte. An earlier version used '*' as the first character of
;each field (mirroring how the CCP's own command-line parser expands a
;typed "*.*" into an FCB) - fltest.asm proved that wrong on real hardware:
;F_SFIRST returned FFh (no matches at all) with '*' present, since this
;BDOS treats it as a literal byte to match rather than a wildcard, while
;plain '?' - the standard, BDOS-level wildcard character - found every
;file correctly.
FL_WILD:
	ld 	hl,XFCB
	ld  (hl),0
	inc hl				; -> name field
	ld  b,11			; ???????.???		- we don't need to provide the dot
FLW_NM:	ld	(hl),'?'
	inc	hl
	djnz	FLW_NM
	ld  b, 24			; remaining FCB length, clear it
FLW_LP:
	ld	(hl),0
	inc	hl
	djnz	FLW_LP
	ret

;A = directory slot (0-3) returned by F_SFIRST/F_SNEXT; prints
;the entry at DMABUF+slot*32
FL_ENTRY:	add	a,a
	add	a,a
	add	a,a
	add	a,a
	add	a,a		;a = slot*32
	ld	hl,DMABUF
	ld	e,a
	ld	d,0
	add	hl,de
	push	hl
	inc	hl		;-> name field
	ld	b,8
FLE_NM:	ld	a,(hl)
	and	7Fh
	call	SNDBYT
	inc	hl
	djnz	FLE_NM
	ld	a,'.'
	call	SNDBYT
	ld	b,3
FLE_EX:	ld	a,(hl)
	and	7Fh
	call	SNDBYT
	inc	hl
	djnz	FLE_EX
	ld	a,'|'
	call	SNDBYT
	pop	hl
	ld	de,15
	add	hl,de		;-> RC field (entry+15)
	ld	a,(hl)
	call	SNDHEX
	ld	a,'|'
	call	SNDBYT
	ret

;--------------------------------------------------------------
;FG<filename> - send file as 128-byte blocks, each 258 hex chars
;(256 data + 2 checksum). Waits for ACK (next block), NAK
;(resend), or ETX (host abandons) after each block.
;--------------------------------------------------------------
DO_FG:	ld	hl,CMDBUF+2
	ld	de,XFCB
	call	PARSEFN
	ld	de,XFCB
	ld	c,F_SFIRST
	call	BDOS
	cp	0FFh
	jp	z,FG_MISS
	ld	de,XFCB
	ld	c,F_OPEN
	call	BDOS
	cp	0FFh
	jp	z,FG_MISS
	ld	de,DMABUF
	ld	c,F_DMAOFF
	call	BDOS
	xor	a
	ld	(ERRCNT),a
FG_BLK:	ld	de,XFCB
	ld	c,F_READ
	call	BDOS
	or	a
	jp	nz,FG_EOF
	call	FG_SEND
FG_WAIT:	call	RDBYT
	cp	ACK
	jp	z,FG_BLK
	cp	NAK
	jp	z,FG_NAK
	cp	ETX
	jp	z,FG_CLOSE
	jp	FG_WAIT
FG_NAK:	ld	a,(ERRCNT)
	inc	a
	ld	(ERRCNT),a
	cp	MAXERR
	jp	nc,FG_GIVEUP
	call	FG_SEND		;dmabuf still holds this block - resend
	jp	FG_WAIT
FG_GIVEUP:	ld	a,ETX
	call	SNDBYT
	jp	FG_CLOSE
FG_EOF:	ld	a,EOT
	call	SNDBYT
FG_CLOSE:	ld	de,XFCB
	ld	c,F_CLOSE
	call	BDOS
	jp	MLOOP
FG_MISS:	ld	a,EOT		;no such file - report as zero blocks
	call	SNDBYT
	jp	MLOOP

;hex-encodes DMABUF (128 bytes) plus its checksum and sends them
FG_SEND:	call	SUMDMA
	ld	(CHKSUM),a
	ld	hl,DMABUF
	ld	b,128
FGS_LP:	ld	a,(hl)
	call	SNDHEX
	inc	hl
	djnz	FGS_LP
	ld	a,(CHKSUM)
	call	SNDHEX
	ret

;--------------------------------------------------------------
;FP<filename> - receive file: existing file deleted first, then
;a fresh file is written from incoming 258-hex-char blocks until
;EOT (done) or ETX (abandoned by sender).
;
;F_DELETE/F_MAKE are real disk I/O and can take a while, so an ACK
;is sent once the file is ready - the host must wait for it before
;streaming the first block, rather than guessing how long file
;creation takes and racing it. ETX instead means creation failed
;(e.g. disk/directory full); either way, this is the only response
;before the block loop starts.
;--------------------------------------------------------------
DO_FP:	ld	hl,CMDBUF+2
	ld	de,XFCB
	call	PARSEFN
	ld	de,XFCB
	ld	c,F_DELETE
	call	BDOS
	ld	de,XFCB
	ld	c,F_MAKE
	call	BDOS
	cp	0FFh
	jp	nz,FP_READY
	ld	a,ETX		;couldn't create the file - host should abort
	call	SNDBYT
	jp	FP_DONE
FP_READY:	ld	a,ACK		;file created - safe to start sending blocks
	call	SNDBYT
	ld	de,DMABUF
	ld	c,F_DMAOFF
	call	BDOS
	xor	a
	ld	(ERRCNT),a
FP_RECV:	call	RDBYT
	cp	EOT
	jp	z,FP_CLOSE
	cp	ETX
	jp	z,FP_CLOSE
	call	FP_BLOCK	;a already holds the block's first hex char
	jp	c,FP_BAD
	ld	de,XFCB
	ld	c,F_WRITE
	call	BDOS
	or	a
	jp	nz,FP_WERR
	ld	a,ACK
	call	SNDBYT
	jp	FP_RECV
FP_BAD:	ld	a,(ERRCNT)
	inc	a
	ld	(ERRCNT),a
	cp	MAXERR
	jp	nc,FP_GIVEUP
	ld	a,NAK
	call	SNDBYT
	jp	FP_RECV
FP_GIVEUP:
FP_WERR:	ld	a,ETX
	call	SNDBYT
FP_CLOSE:	ld	de,XFCB
	ld	c,F_CLOSE
	call	BDOS
FP_DONE:	jp	MLOOP

;Decodes one 258-hex-char block into DMABUF and checks its
;checksum. On entry A = the block's first hex char (already read
;by the caller while peeking for EOT/ETX). Returns carry clear if
;the checksum matched, set otherwise.
FP_BLOCK:	call	HEXVAL
	rlca
	rlca
	rlca
	rlca
	ld	c,a
	call	RDBYT
	call	HEXVAL
	or	c
	ld	hl,DMABUF
	ld	(hl),a
	inc	hl
	ld	b,127
FPB_LP:	call	RDHEXBYTE
	ld	(hl),a
	inc	hl
	djnz	FPB_LP
	call	RDHEXBYTE	;received checksum
	ld	e,a
	call	SUMDMA
	cp	e
	jp	z,FPB_OK
	scf
	ret
FPB_OK:	or	a		;clear carry
	ret

;--------------------------------------------------------------
;CG<filename> - like FG, but each block is nibble-compressed (see
;COMPRESS) before sending: a 4-hex-char length, that many raw
;compressed bytes, then a 2-hex-char checksum of the compressed
;bytes (not of the original 128 bytes - the receiver verifies this
;before attempting to decompress, same reasoning as DO_CP's).
;--------------------------------------------------------------
DO_CG:	ld	hl,CMDBUF+2
	ld	de,XFCB
	call	PARSEFN
	ld	de,XFCB
	ld	c,F_SFIRST
	call	BDOS
	cp	0FFh
	jp	z,CG_MISS
	ld	de,XFCB
	ld	c,F_OPEN
	call	BDOS
	cp	0FFh
	jp	z,CG_MISS
	ld	de,DMABUF
	ld	c,F_DMAOFF
	call	BDOS
	xor	a
	ld	(ERRCNT),a
CG_BLK:	ld	de,XFCB
	ld	c,F_READ
	call	BDOS
	or	a
	jp	nz,CG_EOF
	call	CG_SEND
CG_WAIT:	call	RDBYT
	cp	ACK
	jp	z,CG_BLK
	cp	NAK
	jp	z,CG_NAK
	cp	ETX
	jp	z,CG_CLOSE
	jp	CG_WAIT
CG_NAK:	ld	a,(ERRCNT)
	inc	a
	ld	(ERRCNT),a
	cp	MAXERR
	jp	nc,CG_GIVEUP
	call	CG_SEND		;dmabuf still holds this block - resend
	jp	CG_WAIT
CG_GIVEUP:	ld	a,ETX
	call	SNDBYT
	jp	CG_CLOSE
CG_EOF:	ld	a,EOT
	call	SNDBYT
CG_CLOSE:	ld	de,XFCB
	ld	c,F_CLOSE
	call	BDOS
	jp	MLOOP
CG_MISS:	ld	a,EOT		;no such file - report as zero blocks
	call	SNDBYT
	jp	MLOOP

;Compresses DMABUF (via UNPACK+COMPRESS into CBUF/CBLEN) and sends
;it as a 4-hex length (high byte then low byte - matches the
;16-bit value's own byte order), the raw compressed bytes, then a
;2-hex checksum of them.
CG_SEND:	call	UNPACK
	call	COMPRESS
	ld	hl,(CBLEN)
	ld	a,h
	call	SNDHEX
	ld	a,l
	call	SNDHEX
	call	SUMCBUF
	ld	(CHKSUM),a
	ld	hl,CBUF
	ld	a,(CBLEN)	;low byte only - see SUMCBUF's comment on why
	ld	b,a		;this doubles as a correct DJNZ count at 256 too
	;A real 00h byte can't go out as-is: RDBYT on the receiving end
	;reads via BDOS 6's polling convention, where A=0 means "nothing
	;arrived yet" - a genuine 00h in the stream (compressBlock's
	;literal encoding produces one for a '0' hex digit) would be
	;silently treated as no data and RDBYT would spin forever. 7Fh
	;stands in for it instead of shifting every byte up by one -
	;MAX_MATCH_LEN's own comment explains why 7Fh itself never occurs
	;otherwise, and why a flat +1 isn't safe here (RunCPM's console
	;input masks off bit 7, so anything shifted up to 80h-FFh would
	;arrive corrupted).
CGS_LP:	ld	a,(hl)
	or	a
	jp	nz,CGS_SEND
	ld	a,7Fh
CGS_SEND:
	call	SNDBYT
	inc	hl
	djnz	CGS_LP
	ld	a,(CHKSUM)
	call	SNDHEX
	ret

;--------------------------------------------------------------
;CP<filename> - like FP, but each block is a CP-framed compressed
;block (see CP_LENCHAR) instead of a 258-hex-char one.
;--------------------------------------------------------------
DO_CP:	ld	hl,CMDBUF+2
	ld	de,XFCB
	call	PARSEFN
	ld	de,XFCB
	ld	c,F_DELETE
	call	BDOS
	ld	de,XFCB
	ld	c,F_MAKE
	call	BDOS
	cp	0FFh
	jp	nz,CP_READY
	ld	a,ETX		;couldn't create the file - host should abort
	call	SNDBYT
	jp	CP_DONE
CP_READY:	ld	a,ACK		;file created - safe to start sending blocks
	call	SNDBYT
	ld	de,DMABUF
	ld	c,F_DMAOFF
	call	BDOS
	xor	a
	ld	(ERRCNT),a
CP_RECV:	call	RDBYT
	cp	EOT
	jp	z,CP_CLOSE
	cp	ETX
	jp	z,CP_CLOSE
	call	CP_LENCHAR	;a already holds the length field's first hex char
	jp	c,CP_BAD
	ld	de,XFCB
	ld	c,F_WRITE
	call	BDOS
	or	a
	jp	nz,CP_WERR
	ld	a,ACK
	call	SNDBYT
	jp	CP_RECV
CP_BAD:	ld	a,(ERRCNT)
	inc	a
	ld	(ERRCNT),a
	cp	MAXERR
	jp	nc,CP_GIVEUP
	ld	a,NAK
	call	SNDBYT
	jp	CP_RECV
CP_GIVEUP:
CP_WERR:	ld	a,ETX
	call	SNDBYT
CP_CLOSE:	ld	de,XFCB
	ld	c,F_CLOSE
	call	BDOS
CP_DONE:	jp	MLOOP

;Decodes one CP block into DMABUF. On entry A = the length field's
;first hex char (already read by the caller while peeking for
;EOT/ETX). Reads the rest of the 4-hex-char length into CBLEN, that
;many raw bytes into CBUF, then a 2-hex checksum - verified against
;CBUF before DECOMPRESS is even called, since a corrupted
;compressed byte could otherwise decode into a match referencing
;outside the block (see DECOMPRESS's own header comment). Returns
;carry clear (DMABUF holds the decoded 128 bytes, ready for
;F_WRITE) on success, set on a checksum mismatch or a malformed
;compressed stream.
CP_LENCHAR:	call	HEXVAL
	rlca
	rlca
	rlca
	rlca
	ld	c,a
	call	RDBYT
	call	HEXVAL
	or	c
	ld	h,a		;h = length's high byte
	call	RDHEXBYTE
	ld	l,a		;l = length's low byte
	ld	(CBLEN),hl

	ld	hl,CBUF
	ld	a,(CBLEN)	;low byte only - see SUMCBUF's comment
	ld	b,a
	;Each payload byte arrives with 7Fh standing in for a real 00h (see
	;CG_SEND's matching comment) - undone here before it's stored, so
	;CBUF/SUMCBUF/DECOMPRESS all still see the true value.
CPL_RD:	call	RDBYT
	cp	7Fh
	jp	nz,CPLR_STORE
	xor	a
CPLR_STORE:
	ld	(hl),a
	inc	hl
	djnz	CPL_RD

	call	RDHEXBYTE	;received checksum
	ld	e,a
	call	SUMCBUF
	cp	e
	jp	z,CPL_CKOK
	scf
	ret
CPL_CKOK:	call	DECOMPRESS
	ret	c		;malformed stream - DECOMPRESS already set carry
	call	PACK
	or	a		;clear carry - success
	ret

;==============================================================
;Shared helpers
;==============================================================

;checksum (sum mod 256) of DMABUF[0..127] -> A
SUMDMA:	ld	hl,DMABUF
	ld	b,128
	xor	a
SUMD_LP:	add	a,(hl)
	inc	hl
	djnz	SUMD_LP
	ret

;checksum (sum mod 256) of CBUF[0..CBLEN) -> A. CBLEN's low byte
;doubles as a DJNZ count directly: DJNZ treats B=0 as "loop 256
;times", which is exactly right here too, since a byte that's 0
;only because CBLEN is exactly 256 (0100h) needs the same 256
;iterations. CBLEN is never 0 for a real block (a 128-byte DMABUF
;always compresses to at least a few literal bytes), so this never
;conflates a genuine zero-length case with the 256 case.
SUMCBUF:	ld	hl,CBUF
	ld	a,(CBLEN)
	ld	b,a
	xor	a
SUMC_LP:	add	a,(hl)
	inc	hl
	djnz	SUMC_LP
	ret

;--------------------------------------------------------------
;Unpacks DMABUF's 128 bytes into NIBBUF as 256 individual nibble
;values, high nibble of each byte first (matching the order
;Buffer.toString('hex') produces on the host side) - trades 256
;bytes of scratch RAM for a byte-array LZ77 search in COMPRESS
;with no mid-match bit-shifting.
;--------------------------------------------------------------
UNPACK:	ld	hl,DMABUF
	ld	de,NIBBUF
	ld	b,128
UNPK_LP:	ld	a,(hl)
	ld	c,a
	rrca
	rrca
	rrca
	rrca
	and	0Fh
	ld	(de),a
	inc	de
	ld	a,c
	and	0Fh
	ld	(de),a
	inc	de
	inc	hl
	djnz	UNPK_LP
	ret

;Packs NIBBUF's 256 nibble values back into DMABUF's 128 bytes -
;inverse of UNPACK.
PACK:	ld	hl,NIBBUF
	ld	de,DMABUF
	ld	b,128
PACK_LP:	ld	a,(hl)
	rlca
	rlca
	rlca
	rlca
	and	0F0h
	ld	c,a
	inc	hl
	ld	a,(hl)
	and	0Fh
	or	c
	ld	(de),a
	inc	hl
	inc	de
	djnz	PACK_LP
	ret

;--------------------------------------------------------------
;Nibble-level LZ77 compression of NIBBUF (256 nibble values, one
;per byte) into CBUF, setting CBLEN to the number of bytes written
;(0-256, never more than the 256 input nibbles - a block with no
;matches at all comes out as one literal byte per nibble). The
;general form of this algorithm windows its search to the last 255
;input positions, but that's exactly this whole block's size, so
;the window is always the entire processed-so-far prefix here -
;no start-of-search math needed, just SRCHI from 0.
;--------------------------------------------------------------
COMPRESS:	ld	hl,0
	ld	(CURSOR),hl
	ld	(CBLEN),hl
CMP_LP:	ld	hl,(CURSOR)
	ld	de,256
	or	a
	sbc	hl,de
	jp	nc,CMP_DONE	;CURSOR>=256 -> finished

	xor	a
	ld	(BESTLEN),a
	ld	(BESTOFF),a
	ld	(SRCHI),a	;SRCHI = 0
CMP_SEARCH:
	ld	a,(SRCHI)
	ld	c,a
	ld	a,(CURSOR)	;low byte - CURSOR<256 here, so this is its true value
	sub	c
	jp	z,CMP_SRCHDONE	;SRCHI==CURSOR -> search exhausted
	call	MATCHLEN	;a = match length at SRCHI vs CURSOR (0-63)
	ld	hl,BESTLEN
	cp	(hl)
	jp	c,CMP_SRCHNEXT
	jp	z,CMP_SRCHNEXT
	ld	(hl),a		;BESTLEN = a
	ld	a,(CURSOR)
	ld	c,a
	ld	a,(SRCHI)
	ld	b,a
	ld	a,c
	sub	b		;a = CURSOR-SRCHI (both <256, fits a byte)
	ld	(BESTOFF),a
CMP_SRCHNEXT:
	ld	a,(SRCHI)
	inc	a
	ld	(SRCHI),a
	jp	CMP_SEARCH
CMP_SRCHDONE:
	ld	a,(BESTLEN)
	cp	MIN_MATCH_LEN
	jp	c,CMP_LITERAL

	;--- emit a 3-byte match token ---
	ld	hl,(CBLEN)
	ld	de,CBUF
	add	hl,de
	ld	a,(BESTLEN)
	or	MATCH_MARKER
	ld	(hl),a
	inc	hl
	ld	a,(BESTOFF)
	and	3Fh
	ld	(hl),a
	inc	hl
	ld	a,(BESTOFF)
	srl	a
	srl	a
	srl	a
	srl	a
	srl	a
	srl	a
	ld	(hl),a

	ld	hl,(CBLEN)
	ld	de,3
	add	hl,de
	ld	(CBLEN),hl

	ld	a,(BESTLEN)
	ld	e,a
	ld	d,0
	ld	hl,(CURSOR)
	add	hl,de
	ld	(CURSOR),hl
	jp	CMP_LP

CMP_LITERAL:
	ld	a,(CURSOR)	;low byte - true value, CURSOR<256 here
	ld	e,a
	ld	d,0
	ld	hl,NIBBUF
	add	hl,de
	ld	a,(hl)		;a = NIBBUF[CURSOR]

	ld	hl,(CBLEN)
	ld	de,CBUF
	add	hl,de
	ld	(hl),a

	ld	hl,(CBLEN)
	inc	hl
	ld	(CBLEN),hl

	ld	hl,(CURSOR)
	inc	hl
	ld	(CURSOR),hl
	jp	CMP_LP

CMP_DONE:	ret

;Match length between NIBBUF+SRCHI and NIBBUF+CURSOR, capped at
;MAX_MATCH_LEN nibbles and at nibble 256 (one past the block's
;end). Returns the length in A. Only called from COMPRESS's search
;loop, which guarantees SRCHI<CURSOR<256, so CURSOR's low byte
;(read directly - dw storage is low-byte-first) is its true value
;here, no 16-bit compare needed.
MATCHLEN:	ld	a,(SRCHI)
	ld	e,a
	ld	d,0
	ld	hl,NIBBUF
	add	hl,de
	ex	de,hl		;de -> NIBBUF+SRCHI

	ld	a,(CURSOR)
	ld	l,a
	ld	h,0
	ld	bc,NIBBUF
	add	hl,bc		;hl -> NIBBUF+CURSOR

	ld	a,(CURSOR)
	cpl
	inc	a		;a = 256-CURSOR (two's-complement negate), 1-255
	cp	MAX_MATCH_LEN+1
	jp	c,ML_BUDGET
	ld	a,MAX_MATCH_LEN
ML_BUDGET:
	ld	b,a		;b = remaining comparison budget
	ld	c,0		;c = match length so far
ML_LP:	ld	a,b
	or	a
	jp	z,ML_DONE
	ld	a,(de)
	cp	(hl)
	jp	nz,ML_DONE
	inc	de
	inc	hl
	inc	c
	dec	b
	jp	ML_LP
ML_DONE:	ld	a,c
	ret

;--------------------------------------------------------------
;Decompresses CBUF[0..CBLEN) (CBLEN already set by the caller, from
;the block's 4-hex-char length prefix) into NIBBUF as exactly 256
;nibble values. Returns carry set if the stream was malformed - a
;match referencing before the start of the block, a match or
;literal that would produce more than 256 nibbles, a truncated
;match at the end of CBUF, or fewer than 256 nibbles once CBUF is
;exhausted. CBUF's own checksum (verified by the caller before this
;runs) only proves the compressed BYTES arrived intact, not that
;they decode to something sane - a host/device algorithm mismatch,
;not just line noise, could still get this far, and a bad match's
;offset/length would otherwise read or write outside NIBBUF.
;--------------------------------------------------------------
DECOMPRESS:	ld	hl,0
	ld	(CBIDX),hl
	ld	(NBIDX),hl
DCP_LP:	ld	hl,(CBLEN)
	ex	de,hl
	ld	hl,(CBIDX)
	or	a
	sbc	hl,de
	jp	nc,DCP_DONE	;CBIDX>=CBLEN -> all compressed bytes consumed

	ld	hl,(CBIDX)
	ld	de,CBUF
	add	hl,de
	ld	a,(hl)
	and	MATCH_MARKER
	jp	nz,DCP_MATCH

	;--- literal ---
	ld	hl,(CBIDX)
	ld	de,CBUF
	add	hl,de
	ld	a,(hl)		;a = literal nibble value (0-15)
	call	DCP_EMIT
	jp	c,DCP_BAD
	ld	hl,(CBIDX)
	inc	hl
	ld	(CBIDX),hl
	jp	DCP_LP

DCP_MATCH:
	;need 3 bytes available: CBIDX+3 <= CBLEN
	ld	hl,(CBLEN)
	ex	de,hl
	ld	hl,(CBIDX)
	ld	bc,3
	add	hl,bc
	or	a
	sbc	hl,de		;hl = (CBIDX+3)-CBLEN
	jp	z,DCP_MLEN_OK	;exactly enough - fine
	jp	p,DCP_BAD	;strictly more needed than available
DCP_MLEN_OK:
	ld	hl,(CBIDX)
	ld	de,CBUF
	add	hl,de
	ld	a,(hl)
	and	3Fh
	ld	(MDLEN),a

	ld	hl,(CBIDX)
	inc	hl
	ld	de,CBUF
	add	hl,de
	ld	a,(hl)
	and	3Fh
	ld	b,a		;b = low 6 bits of offset

	ld	hl,(CBIDX)
	ld	de,2
	add	hl,de
	ld	de,CBUF
	add	hl,de
	ld	a,(hl)
	and	3
	sla	a
	sla	a
	sla	a
	sla	a
	sla	a
	sla	a		;a = high 2 bits of offset, shifted into place
	or	b		;a = full offset (0-255)
	ld	(MOFF),a

	;MSTART = NBIDX-offset; bad if offset>NBIDX (negative start)
	ld	hl,(NBIDX)
	ld	a,(MOFF)
	ld	e,a
	ld	d,0
	or	a
	sbc	hl,de
	jp	c,DCP_BAD
	ld	a,l		;fits a byte - see MSTART's own comment
	ld	(MSTART),a

	;bad if NBIDX+MDLEN > 256
	ld	hl,256
	ex	de,hl		;de = 256
	ld	hl,(NBIDX)
	ld	a,(MDLEN)
	ld	c,a
	ld	b,0
	add	hl,bc		;hl = NBIDX+MDLEN
	or	a
	sbc	hl,de
	jp	z,DCP_NLEN_OK	;exactly 256 -> fills the block exactly, fine
	jp	p,DCP_BAD	;>256 -> overflow
DCP_NLEN_OK:
	ld	a,(MDLEN)
	ld	(MCNT),a
DCP_COPY:
	ld	a,(MCNT)
	or	a
	jp	z,DCP_MATCHDONE
	ld	a,(MSTART)
	ld	e,a
	ld	d,0
	ld	hl,NIBBUF
	add	hl,de
	ld	a,(hl)		;a = NIBBUF[MSTART]
	call	DCP_EMIT
	jp	c,DCP_BAD	;shouldn't happen (already bounds-checked above)
	ld	a,(MSTART)
	inc	a
	ld	(MSTART),a
	ld	a,(MCNT)
	dec	a
	ld	(MCNT),a
	jp	DCP_COPY
DCP_MATCHDONE:
	ld	hl,(CBIDX)
	ld	de,3
	add	hl,de
	ld	(CBIDX),hl
	jp	DCP_LP

DCP_BAD:	scf
	ret

DCP_DONE:
	;success only if exactly 256 nibbles were produced - a short
	;stream (matches/literals adding up to less than the full
	;block) is just as malformed as one that overflows.
	ld	hl,(NBIDX)
	ld	de,256
	or	a
	sbc	hl,de
	jp	z,DCP_OK
	scf
	ret
DCP_OK:	or	a		;clear carry - success
	ret

;Writes A to NIBBUF[NBIDX] and increments NBIDX. Returns carry set
;(without writing) if NBIDX is already 256 - belt-and-suspenders on
;top of DECOMPRESS's own bounds checks above, not the primary guard.
DCP_EMIT:	push	af
	ld	hl,256
	ex	de,hl
	ld	hl,(NBIDX)
	or	a
	sbc	hl,de
	jp	nc,DCPE_OVF	;NBIDX>=256
	pop	af
	ld	hl,(NBIDX)
	ld	de,NIBBUF
	add	hl,de
	ld	(hl),a
	ld	hl,(NBIDX)
	inc	hl
	ld	(NBIDX),hl
	or	a
	ret
DCPE_OVF:	pop	af
	scf
	ret

;Z80 has no "CALL (HL)" opcode - CALL here pushes the return address,
;then JP (HL) transfers control to HL without touching the stack, so
;the callee's own RET lands back right after the "call CALLHL".
;Used by DO_DL to call the BIOS's SELDSK entry via a computed address.
CALLHL:	jp	(hl)

;sends A as two uppercase hex chars
SNDHEX:	push	af
	rrca
	rrca
	rrca
	rrca
	and	0Fh
	call	HEXDIG
	pop	af
	and	0Fh
	call	HEXDIG
	ret

;A = 0-15 -> sends the matching ASCII hex digit
HEXDIG:	cp	10
	jp	c,HXD_NUM
	add	a,'A'-10
	jp	SNDBYT
HXD_NUM:	add	a,'0'
	jp	SNDBYT

;A = ASCII hex char ('0'-'9','A'-'F') -> A = 0-15
HEXVAL:	sub	'0'
	cp	10
	ret	c
	sub	7
	ret

;reads two hex chars from the link, returns the combined byte in A
RDHEXBYTE:	call	RDBYT
	call	HEXVAL
	rlca
	rlca
	rlca
	rlca
	ld	c,a
	call	RDBYT
	call	HEXVAL
	or	c
	ret

;--------------------------------------------------------------
;Console I/O primitives (BDOS function 6). Preserve BC/DE/HL so
;callers can freely use them as loop counters/pointers around a
;send/receive without extra bookkeeping.
;--------------------------------------------------------------
SNDSTR:	
	ld 	a,(hl)
	cp	0
	call nz,SNDBYT
	inc	hl
	jr	nz,SNDSTR
	ret

SNDBYT:	push	bc
	push	de
	push	hl
	ld	e,a
	ld	c,C_DIRIO
	call	BDOS
	pop	hl
	pop	de
	pop	bc
	ret

RDBYT:	push	bc
	push	de
	push	hl
RDB_LP:	ld	e,0FFh
	ld	c,C_DIRIO
	call	BDOS
	or	a
	jp	z,RDB_LP
	pop	hl
	pop	de
	pop	bc
	ret

;reads a CR-terminated command line into CMDBUF. Always leaves a
;CR one byte past whatever was actually read, so a short command
;never sees stale bytes left over from a longer previous one.
RDLINE:	ld	hl,CMDBUF
RDLN_LP:	call	RDBYT
	cp	CR
	jp	z,RDLN_END
	ld	(hl),a
	inc	hl
	jp	RDLN_LP
RDLN_END:	ld	(hl),CR
	ret

;--------------------------------------------------------------
;Parses a CR-terminated "NAME.EXT" filename at HL into the FCB at
;DE (drive defaults to 0/current; name & type space-padded and
;upper-cased).
;--------------------------------------------------------------
PARSEFN:	ex	de,hl
	ld	(FCBSAV),hl
	ex	de,hl
	; zero the whole FCB first - EX/S1/S2/CR/allocation-map bytes
	; matter to F_OPEN/F_READ/F_WRITE and XFCB is reused across
	; commands, so leftover data from a previous FG/FP must not
	; survive into this one.
	push	de
	ld	b,36
	xor	a
PF_ZERO:	ld	(de),a
	inc	de
	djnz	PF_ZERO
	pop	de
	push	de
	inc	de
	ld	b,11
	ld	a,' '
PF_CLR:	ld	(de),a
	inc	de
	djnz	PF_CLR
	pop	de
	inc	de		;-> FCB+1 (name)
	ld	b,8
PF_NM:	ld	a,(hl)
	cp	CR
	jp	z,PF_RET
	cp	'.'
	jp	z,PF_EXT
	call	PF_UP
	ld	(de),a
	inc	de
	inc	hl
	djnz	PF_NM
PF_SKNM:	ld	a,(hl)
	cp	CR
	jp	z,PF_RET
	cp	'.'
	jp	z,PF_EXT
	inc	hl
	jp	PF_SKNM
PF_EXT:	inc	hl		;skip '.'
	push	hl
	ld	hl,(FCBSAV)
	ld	de,9
	add	hl,de
	ex	de,hl		;de = fcb+9
	pop	hl
	ld	b,3
PF_EX2:	ld	a,(hl)
	cp	CR
	jp	z,PF_RET
	call	PF_UP
	ld	(de),a
	inc	de
	inc	hl
	djnz	PF_EX2
PF_RET:	ret

;lower-case letter in A -> upper-case; leaves other chars alone
PF_UP:	cp	'a'
	ret	c
	cp	'z'+1
	ret	nc
	and	5Fh
	ret

;==============================================================
;Data
;==============================================================
OLD_SP:  	dw	0000h
DRVIDX:		ds	1
ORIGDRV:	ds	1
CHKSUM:		ds	1
ERRCNT:		ds	1
FCBSAV:		ds	2
BIOSBASE:	ds	2
CMDBUF:		ds	40
XFCB:		ds	36
DMABUF:		ds	128
VERSION:	db	'1.2',0

;CG/CP compression working storage - see COMPRESS/DECOMPRESS.
;CURSOR/CBLEN/CBIDX/NBIDX are 16-bit (dw) because each needs to
;represent 256 itself (one past the last valid index) as a
;distinct, comparable value - an 8-bit counter would wrap 255->0
;right at that boundary. Everything else here only ever holds a
;value strictly less than whatever 16-bit bound bounds it (e.g.
;SRCHI < CURSOR <= 256, so SRCHI itself is always <= 255), so a
;byte (db) is enough.
CURSOR:		dw	0
SRCHI:		ds	1
BESTLEN:	ds	1
BESTOFF:	ds	1
CBLEN:		dw	0
CBIDX:		dw	0
NBIDX:		dw	0
MSTART:		ds	1
MCNT:		ds	1
MDLEN:		ds	1
MOFF:		ds	1
NIBBUF:		ds	256
CBUF:		ds	256

	end
