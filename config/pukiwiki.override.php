<?php
// ビルド時の pukiwiki.ini.php の設定上書き

$adminpass = getenv('PUKIWIKI_ADMINPASS') ?: $adminpass; // // 管理者パスワードを環境変数 PUKIWIKI_ADMINPASS から読み込む
