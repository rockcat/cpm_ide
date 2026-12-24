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
