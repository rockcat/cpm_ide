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

