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

