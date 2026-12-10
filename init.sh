#!/bin/bash

NAME="Shell.Xu"
EMAIL="shell909090@gmail.com"
EDITOR="vim"

_update() {
  wget -O init.new 'https://github.com/shell909090/utils/raw/master/init.sh' && mv init.new init.sh && chmod +x init.sh
}

_aptsrc() {
    CFG=/etc/apt/sources.list.d/debian.sources
    if [ ! -e $CFG ]; then
	if [ -s /etc/apt/sources.list ]; then
	    echo "Existing /etc/apt/sources.list: migrate its entries before creating $CFG" >&2
	    return 1
	fi
	mkdir -p /etc/apt/sources.list.d || return
	cat > $CFG <<EOF
Types: deb
URIs: https://mirrors.ustc.edu.cn/debian
Suites: trixie trixie-updates trixie-backports
Components: main contrib non-free non-free-firmware
Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg

Types: deb
URIs: https://security.debian.org/debian-security
Suites: trixie-security
Components: main contrib non-free non-free-firmware
Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg
EOF
	[ $? -eq 0 ] || return 1
    fi
    apt-get update
}

_aptproxy() {
    CFG=/etc/apt/apt.conf.d/98proxy
    if [ ! -e $CFG ]; then
	cat > $CFG <<EOF
Acquire::http::Proxy "http://192.168.33.1:8118/";
Acquire::https::Proxy "http://192.168.33.1:8118/";
EOF
    fi
}

_aptipv4() {
    CFG=/etc/apt/apt.conf.d/99force-ipv4
    if [ ! -e $CFG ]; then
	cat > $CFG <<EOF
Acquire::ForceIPv4 "true";
EOF
    fi
}

_aptinst() {
    apt-get install sudo less curl wget -y
    apt-get install isc-dhcp-client iputils-ping mtr-tiny netcat-openbsd -y
    # dnsutils - too big
    apt-get install vim nano htop tmux -y
}

sshd-ecdsa384-key() {
    local key=/etc/ssh/ssh_host_ecdsa384_key
    if [ ! -e "$key" ]; then
	ssh-keygen -q -t ecdsa -b 384 -N '' -f "$key" || return
    fi
}

_sshd-config() {
    local cfg=/etc/ssh/sshd_config.d/50-harden.conf
    local effective_config
    sshd-ecdsa384-key || return
    mkdir -p /etc/ssh/sshd_config.d || return
    if [ ! -e "$cfg" ]; then
	cat > "$cfg" <<EOF
PasswordAuthentication no
PermitEmptyPasswords no
PermitRootLogin no
UseDNS no
HostKey /etc/ssh/ssh_host_ecdsa384_key
HostKey /etc/ssh/ssh_host_rsa_key
HostKeyAlgorithms ecdsa-sha2-nistp384,rsa-sha2-512,rsa-sha2-256
KexAlgorithms mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com
MACs hmac-sha2-256-etm@openssh.com,hmac-sha2-512-etm@openssh.com,umac-128-etm@openssh.com
EOF
	[ $? -eq 0 ] || return 1
    fi
    /usr/sbin/sshd -t || return
    effective_config=$(/usr/sbin/sshd -T) || return
    printf '%s\n' "$effective_config" | grep -E '^(passwordauthentication|permitemptypasswords|permitrootlogin|usedns|hostkey|hostkeyalgorithms|kexalgorithms|macs) ' || return
    echo "SSH configuration check passed."
    systemctl reload ssh.service || return
    echo "SSH service reloaded."
}

_sshd-hostkey() {
    rm /etc/ssh/*host* || return
    sshd-ecdsa384-key || return
    dpkg-reconfigure openssh-server
}

ipXtables() {
    read -p "open ports [22]: " ports
    if [ -z "$ports" ]; then
	ports="22"
    fi

    $IPT -F
    $IPT -A INPUT -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
    $IPT -A INPUT -i lo -j ACCEPT
    if [ "$1" == "ipv4" ]; then
	$IPT -A INPUT -p icmp -j ACCEPT
    else
	$IPT -A INPUT -p ipv6-icmp -j ACCEPT
    fi
    $IPT -A INPUT -p tcp -m multiport --dports "$ports" -j ACCEPT
    $IPT -P INPUT DROP
    $IPT -P FORWARD DROP
    ${IPT}-save
}

_iptables() {
    IPT=iptables
    if [ ! -e /etc/iptables/rules.v4 ]; then
	apt-get install -y iptables-persistent
	ipXtables ipv4 > /etc/iptables/rules.v4
    fi
}

_ip6tables() {
    IPT=ip6tables
    if [ ! -e /etc/iptables/rules.v6 ]; then
	apt-get install -y iptables-persistent
	ipXtables ipv6 > /etc/iptables/rules.v6
    fi
}

_sysctl() {
    CFG=/etc/sysctl.d/net.conf
    if [ ! -e $CFG ]; then
	cat > $CFG <<EOF
# 高级拥塞控制算法
net.ipv4.tcp_congestion_control = bbr
net.core.default_qdisc = fq
# 大缓冲区，牺牲内存换取网络性能
net.core.rmem_default = 2621440
net.core.rmem_max = 16777216
net.core.wmem_default = 655360
net.core.wmem_max = 16777216
net.ipv4.tcp_rmem = 4096 2621440 16777216
net.ipv4.tcp_wmem = 4096 655360 16777216
# 快速失败
net.ipv4.tcp_retries2 = 8
EOF
    fi
    sysctl -p /etc/sysctl.d/net.conf
    CFG=/etc/sysctl.d/hardening.conf
    if [ ! -e $CFG ]; then
	cat > $CFG <<EOF
# 路由器启用
# net.ipv4.ip_forward = 1
# net.ipv6.conf.all.forwarding = 1
# 反向路径过滤（防 IP 欺骗。多出口、隧道或非对称路由改为2）
net.ipv4.conf.all.rp_filter = 1
net.ipv4.conf.default.rp_filter = 1
# 拒绝 ICMP 重定向
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.default.accept_redirects = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.default.send_redirects = 0
# 拒绝源路由包
net.ipv4.conf.all.accept_source_route = 0
net.ipv4.conf.default.accept_source_route = 0
# 内核指针隐藏（1=仅限 CAP_SYSLOG，2=完全隐藏）
kernel.kptr_restrict = 1
# 内核日志访问控制
kernel.dmesg_restrict = 1
EOF
    fi
    sysctl -p /etc/sysctl.d/hardening.conf
}

_service() {
    dpkg-reconfigure locales
    dpkg-reconfigure tzdata
    # ln -sf bash /bin/sh
}

set-bash-config() {
    key="$1"
    value="$2"
    sed -i "s/^\W*$key=.*/$key=\"$value\"/" "$CFG"
    if ! grep -q "$key=\"$value\"" "$CFG" > /dev/null
    then
	echo "$key=\"$value\"" >> "$CFG"
    fi
}

_user() {
    CFG=~/.bashrc
    if ! grep -q '^PATH' "$CFG"
    then
	sed -i '4iPATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$HOME/bin:$HOME/.local/bin"' "$CFG"
    fi
    set-bash-config "export EDITOR" "$EDITOR"
    set-bash-config "export DEBEMAIL" "$EMAIL"
    set-bash-config "export DEBFULLNAME" "$NAME"
}

_pubkey() {
    mkdir -p ~/.ssh/
    chmod 700 ~/.ssh/
    if [[ ! -e ~/.ssh/authorized_keys ]]; then
	touch ~/.ssh/authorized_keys
    fi
    if ! grep -q 'AAAAC3NzaC1lZDI1NTE5AAAAIDY68j54g7G5+xE4qJ8RmotQwa3PR3RQO3Fy+sICrxQv' ~/.ssh/authorized_keys
    then
	cat >> ~/.ssh/authorized_keys <<EOF
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDY68j54g7G5+xE4qJ8RmotQwa3PR3RQO3Fy+sICrxQv 202511
EOF
    fi
    if ! grep -q 'lioPRFbqzgqqlffpcQp8ydgY11gXVx8ZZ0ZRfBvDAZi2wvXJoirzCb0OrPwAPpYo5EtxJe3wo' ~/.ssh/authorized_keys
    then
	cat >> ~/.ssh/authorized_keys <<EOF
ecdsa-sha2-nistp384 AAAAE2VjZHNhLXNoYTItbmlzdHAzODQAAAAIbmlzdHAzODQAAABhBNs4EbH/lioPRFbqzgqqlffpcQp8ydgY11gXVx8ZZ0ZRfBvDAZi2wvXJoirzCb0OrPwAPpYo5EtxJe3wo/QOc3iHNlNOJxd2MhZ1vedFZ/cRo9Qp+uaAKhZ1JMexvfXlrQ== ybk5c-ecp384-202510
EOF
    fi
    chmod 600 ~/.ssh/authorized_keys
}

_ssh-config() {
    CFG=~/.ssh/config
    if [ ! -e $CFG ]; then
	cat > $CFG <<EOF
ServerAliveInterval	30
ForwardAgent		no
# ControlMaster		auto
# ControlPath		/tmp/ssh_mux_%h_%p_%r
# ControlPersist	10m
EOF
    fi
}

_git-config() {
    CFG=~/.gitconfig
    if [ ! -e $CFG ]; then
	cat > $CFG <<EOF
[user]
        name = $NAME
        email = $EMAIL
[core]
        editor = $EDITOR
[merge]
        tool = meld
[color]
        ui = auto
[alias]
        s = status
        st = status
        sw = switch
        f = fetch
        d = diff
        br = branch
	rb = rebase
        co = checkout
        ci = commit
	lg = log --color --graph --pretty=format:'%Cred%h%Creset -%C(yellow)%d%Creset %s %Cgreen(%cr) %C(bold blue)<%an>%Creset' --abbrev-commit
[init]
	templatedir = ~/.git_template
	defaultBranch = main
[pull]
	ff = only
[push]
	default = current
EOF
    fi
}

_emacs() {
    if [ ! -e ~/.emacs.d ]; then
	apt-get install -y git make emacs auto-complete-el dictionary-el emacs-goodies-el color-theme magit
	git clone git://github.com/shell909090/emacscfg.git ~/.emacs.d
	make -C ~/.emacs.d install
    fi
}

_help() {
    declare -F | while read line;
    do
	if [ ${line:11:1} == "_" ]; then
	    echo ${line:12}
	fi
    done
}

fn="$1"
shift
if declare -F "_$fn" > /dev/null
then
    "_$fn" "$@"
else
    _help
fi
