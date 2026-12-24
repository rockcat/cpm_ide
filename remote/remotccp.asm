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

#include "remotccp/commands.asm"
#include "remotccp/transfer.asm"
#include "remotccp/compression.asm"
#include "remotccp/console.asm"

	end
