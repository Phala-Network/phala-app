; The installer of the Chat trial: the one of the released app under names of its
; own, as in core/src/brand/trial.rs. It installs no command, so it does not look
; for those of the released app, which would stop it.
!define PAP_TRIAL
!define PAP_DISPLAY_NAME "Phala Chat Trial"
!define DATA_IDENTIFIER "com.phala.chat.trial"
!include "${__FILEDIR__}\windows.nsh"
