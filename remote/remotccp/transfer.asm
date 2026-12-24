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

