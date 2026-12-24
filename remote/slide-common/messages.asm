; Messages
; ============================================================================
msg_banner_recv DB	"SLIDE v0.5.1 - Receive mode", 13, 10, '$'
msg_banner_send DB	"SLIDE v0.5.1 - Send mode", 13, 10, '$'
msg_sending     DB	"Sending: ", '$'
msg_done        DB	13, 10, "Transfer complete!", 13, 10, '$'
msg_done_session DB	13, 10, "Session complete.", 13, 10, '$'
msg_err_hdr     DB	13, 10, "Error: bad header frame", 13, 10, '$'
msg_err_handshake DB	13, 10, "Error: PC did not send RDY (handshake timeout)", 13, 10, '$'
msg_err_file    DB	13, 10, "Error: can't create file", 13, 10, '$'
msg_err_disk    DB	13, 10, "Error: disk write failed", 13, 10, '$'
msg_err_open    DB	13, 10, "Error: can't open file", 13, 10, '$'
msg_err_nopc    DB	13, 10, "Error: PC not responding", 13, 10, '$'
msg_dbg_ok      DB	13, 10, "DBG: header frame OK", 13, 10, '$'
msg_dbg_fail    DB	13, 10, "DBG: recv_frame failed", 13, 10, '$'
msg_dbg_crc     DB	"DBG: CRC mismatch cmp/prs: ", '$'
msg_dbg_tmo     DB	"DBG: timeout in payload", 13, 10, '$'
msg_err_abort   DB	13, 10, "Transfer aborted - connection lost", 13, 10, '$'
msg_cancelled   DB	13, 10, "Transfer cancelled by peer", 13, 10, '$'
                END	entry

