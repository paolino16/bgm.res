/* Main Progress of Kanban Desktop */

const { app ,BrowserWindow, Menu , Tray, shell, ipcRenderer,ipcMain, nativeTheme} = require('electron')
const path = require('path');
const appDialog=require('./js/app-dialog-main.cjs');
var packageGet = require("./package.json");
const { PARAMS, VALUE,  MicaBrowserWindow, IS_WINDOWS_11, WIN10 } = require('mica-electron'); //导入Mica Electron
require('@electron/remote/main').initialize(); //初始化dialog renderer
const Store = require('electron-store'); Store.initRenderer(); //初始化electron-store
let SysdataOption={
  name:"sysdata",//文件名称,默认 config
  fileExtension:"json",//文件后缀,默认json
}; const sysdata = new Store(SysdataOption); if(!sysdata.get("Settings")) sysdata.set(require("./sysdata_default.json"));                          //?创建electron-store存储资源库对象-系统设置存储
const hasInstanceLock = app.requestSingleInstanceLock();
if (!hasInstanceLock) app.quit();
let mainWindow = null;
let tray = null;
let stopDownloads;
let quitting = false;
let downloadsStopped = false;
let reopenAfterQuit = false;
let pendingCallback = process.argv.find(argument => /^bgmres:/i.test(argument));
let reopenCallback;

function destroyTray() {
  tray?.destroy();
  tray = null;
}

function sendLoginCallback(win, callback) {
  try { win.webContents.send('logincode', decodeURI(callback)); }
  catch (error) { console.warn('Invalid login callback:', error.message); }
}

app.on('before-quit', event => {
  if (quitting) {
    if (!downloadsStopped) event.preventDefault();
    return;
  }
  quitting = true;
  if (!stopDownloads) {
    downloadsStopped = true;
    destroyTray();
    return;
  }
  event.preventDefault();
  Promise.resolve().then(stopDownloads).catch(error => {
    console.error('Download shutdown failed:', error.message);
  }).finally(() => {
    downloadsStopped = true;
    destroyTray();
    app.quit();
  });
});
app.once('will-quit', () => {
  if (!reopenAfterQuit) return;
  const args = process.argv.slice(1).filter(argument => !/^bgmres:/i.test(argument));
  if (reopenCallback) args.push(reopenCallback);
  app.relaunch({args});
});
ipcMain.on('app:relaunch', () => {
  reopenAfterQuit = true;
  app.quit();
});
app.on('second-instance', (_event, commandLine) => {
  const callback = commandLine.find(argument => /^bgmres:/i.test(argument));
  if (quitting) {
    reopenAfterQuit = true;
    if (callback) reopenCallback = callback;
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isLoadingMainFrame()) {
    if (callback) pendingCallback = callback;
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (callback) sendLoginCallback(mainWindow, callback);
});

function createWindow (afterShow) {
    const screenElectron = require('electron').screen;
    const display = screenElectron.getDisplayNearestPoint(screenElectron.getCursorScreenPoint());
    const desktopBounds = require('./js/desktop-window.cjs').desktopBounds(display.workArea);
    var win = null; //?主程序窗口对象
    // 创建主程序浏览器窗口
    if(sysdata.get("Settings.checkboxB.LocalStorageSystemOpenMicaMode")==true) //!启用 Acrylic window
    {
      win = new MicaBrowserWindow({
        ...desktopBounds,
        //x: screenElectron.getPrimaryDisplay().workAreaSize.width-360,
        //y: screenElectron.getPrimaryDisplay().workAreaSize.height-500,
        alwaysOnTop: false,        //不置顶显示
        transparent: false,        //底部透明
        autoHideMenuBar: true,
        show: false,
        frame: true,
        titleBarStyle: "hidden",
        titleBarOverlay: {
          color: "#202020",
          symbolColor: "white", },
        maximizable: true,
        minimizable: true,
        resizable: true,           //窗口可调节大小
        icon: path.join(__dirname, './assets/icons/app.ico'),
        webPreferences: {
          devTools: true,
          nodeIntegration: true,
          enableRemoteModule: true,
          contextIsolation: false,
          webviewTag: true,
          zoomFactor: 1,

        }
      })

      win.setAcrylic();

      // if(IS_WINDOWS_11)  {win.setMicaTabbedEffect();win.setAutoTheme();} else if(WIN10) 

      // 并且为你的应用加载index.html
      win.webContents.setUserAgent(`JimHan/bgm.res/${packageGet.version} (Windows) (https://github.com/JimHans/bgm.res)`);
      win.loadFile(path.join(__dirname, 'desktop.html'));

      require('@electron/remote/main').enable(win.webContents) // 启用 electron/remote web组件

      win.once('ready-to-show', () => {
        SetDockerTasks(); //设置任务栏快速任务
        win.show();
      })
      // win.webContents.openDevTools();
    }   
    else  //!不启用 Acrylic window
    {
      win = new BrowserWindow({
        ...desktopBounds,
        //x: screenElectron.getPrimaryDisplay().workAreaSize.width-360,
        //y: screenElectron.getPrimaryDisplay().workAreaSize.height-500,
        alwaysOnTop: false,        //不置顶显示
        transparent: false,        //底部透明
        autoHideMenuBar: true,
        show: false,
        frame: true,
        titleBarStyle: "hidden",
        titleBarOverlay: {
          color: "#202020",
          symbolColor: "white", },
        maximizable: true,
        minimizable: true,
        resizable: true,           //窗口可调节大小
        icon: path.join(__dirname, './assets/icons/app.ico'),
        webPreferences: {
          devTools: true,
          nodeIntegration: true,
          enableRemoteModule: true,
          contextIsolation: false,
          webviewTag: true,
          zoomFactor: 1,

        }
      })
    
      // 并且为你的应用加载index.html
      win.webContents.setUserAgent(`JimHan/bgm.res/${packageGet.version} (Windows) (https://github.com/JimHans/bgm.res)`);
      win.loadFile(path.join(__dirname, 'desktop.html'));

      require('@electron/remote/main').enable(win.webContents) // 启用 electron/remote web组件

      win.once('ready-to-show', () => {
        SetDockerTasks(); //设置任务栏快速任务
        win.show();
      })
      // win.webContents.openDevTools();
    }

    mainWindow = win;
    win.webContents.once('did-finish-load', () => {
      if (!pendingCallback) return;
      sendLoginCallback(win, pendingCallback);
      pendingCallback = undefined;
    });
    if (afterShow) win.once('show', () => setImmediate(afterShow));
    win.on('closed', function() {
      mainWindow = null;
      app.quit();});
//系统托盘右键菜单
var trayMenuTemplate = [
    {
      label: 'bgm.res',
      enabled: false,
      icon: path.join(__dirname, './assets/icons/TrayMenu.png')
    },
    {
      type: 'separator'
    }, //分隔线
    {
      label: '下载任务',
      click: function () {win.show();win.webContents.send('MainWindow','OpenDownloadsPage');} //打开相应页面
    },
    {
      label: '媒体库',
      click: function () {win.show();win.webContents.send('MainWindow','OpenMediaPage');} //打开相应页面
    },
    {
      label: '资源整理',
      click: function () {win.show();win.webContents.send('MainWindow','OpenOrganizerPage');} //打开相应页面
    },
    {
      label: '设置',
      submenu: [
        {
          label: '偏好设置',
          click: function () {win.show();win.webContents.send('MainWindow','OpenSettingsPage');} //打开相应页面
        },
        {
          label: '开启总在最上',
          type: 'checkbox',
          checked: false,
          click: (menuItem) => {
            // 处理单击事件
            if(menuItem.checked==true){win.setAlwaysOnTop(true);}//设置总在最上settings.setAlwaysOnTop(true);
            else if(menuItem.checked==false){win.setAlwaysOnTop(false);}//取消设置总在最上settings.setAlwaysOnTop(false);
          }
        }
      ]
    },
    {
      type: 'separator'
    }, //分隔线
    {
      label: '关于',
      click: function () {
        win.show();
        appDialog.choose(win.webContents,{title:'关于',detail:packageGet.name+' v'+packageGet.version+packageGet.buildinf+' Powered By Electron™.',buttons:[
          {label:'关闭',value:true,kind:'primary',cancel:true,autofocus:true}
        ]}).catch(error=>console.warn('About dialog:',error.message));
      } //打开相应页面
    },
    // {
      // submenu: [
      //   {
      //     label: '开启总在最上',
      //     click: function () {win.setAlwaysOnTop(true);}, //设置总在最上settings.setAlwaysOnTop(true);
      //     type: 'radio'
      //   },
      //   {
      //     label: '关闭总在最上',
      //     click: function () {win.setAlwaysOnTop(false);}, //取消设置总在最上settings.setAlwaysOnTop(false);
      //     type: 'radio'
      //   },
      // ],
    // },
    {
        label: '退出',
        click: function () {
          win.show();
          appDialog.choose(win.webContents,{title:'退出 bgm.res？',detail:'正在进行的下载会保存进度，下次启动时继续。',buttons:[
            {label:'取消',value:false,kind:'quiet',cancel:true,autofocus:true},
            {label:'退出',value:true,kind:'primary'}
          ]}).then(confirmed=>{if(confirmed)app.quit();}).catch(error=>console.warn('Exit dialog:',error.message));
        }
    }
];

ipcMain.on("MainWindow",(event,data) => {
  const owner=BrowserWindow.fromWebContents(event.sender);
  if(owner&&owner!==win){
    if(data==='Close'){owner.close();return;}
    if(data==='Hide'){owner.minimize();return;}
    if(data==='Refresh'){owner.reload();return;}
  }
  console.log(data);
  if(data == 'Close') {event.preventDefault();app.quit();}
  if(data == 'Hide') {event.preventDefault();win.hide();}
  if(data == 'Refresh') {win.reload();}
  if(data.slice(0,18) == 'RefreshArchivePage') {win.webContents.send('data',data);}
  if(data.slice(0,15) == 'InitArchivePage') {win.webContents.send('data',data);}
});//监听主程序标题栏操作最小化与关闭、刷新

//开发人员工具打开监听
ipcMain.on("dev",(event,data) => {
  console.log(data); 
  if(data == 'Open') {win.webContents.openDevTools();}
});

//图标的上下文菜单
const trayIcon = path.join(__dirname, 'assets/icons');//选取目录
tray = new Tray(path.join(trayIcon, 'app.ico'));
let contextMenu = Menu.buildFromTemplate(trayMenuTemplate);

tray.on('click', function() {
  // 显示主程序
  win.show();
});//设置点击托盘显示主程序

//设置此托盘图标的悬停提示内容
tray.setToolTip(packageGet.name+" v"+packageGet.version);

app.setAppUserModelId(packageGet.name+" v"+packageGet.version);
//设置此图标的上下文菜单
tray.setContextMenu(contextMenu);

app.setAsDefaultProtocolClient('bgmres');
//注册唤醒链接，处理回调数据
}

// Electron会在初始化完成并且准备好创建浏览器窗口时调用这个方法
// 部分 API 在 ready 事件触发后才能使用。
if (hasInstanceLock) app.whenReady().then(async () => {
  const linked = await require('./js/rename-binding-main.cjs').start({ipcMain, app, sysdata, snapshotStore:new Store({name:'discovery-cache'}), Datastore: require('nedb')});
  const notify=(channel,value)=>{for(const window of BrowserWindow.getAllWindows())if(!window.isDestroyed())window.webContents.send(channel,value);};
  const mpcBridge=require('./js/mpc-session-bridge.cjs').register({ipcMain,app,sysdata,fetchImpl:(url,options)=>require('electron').net.fetch(url,options),notify});
  require('./js/episode-playlist.cjs').setSessionBridge(mpcBridge);
  await require('./js/screenshot-library.cjs').register({ipcMain,app,sysdata,directory:linked.directory,Datastore:require('nedb'),getData:()=>linked.data,getCatalog:linked.getCatalog,sessionBridge:mpcBridge,notify});
  stopDownloads = require('./js/resource-search-main.cjs').register({ipcMain,app,sysdata,organizer:linked.organizer});
  require('./js/subtitle-sources-main.cjs').register({ipcMain,app,sysdata});
  createWindow(async () => {
    if (quitting) return;
    try { await linked.validateStartup(); }
    catch (error) { console.error('Startup library validation failed:', error.message); }
    if (!quitting) linked.hydrate().catch(error => console.error('Metadata hydration failed:', error.message));
  });
}).catch(error => { dialog.showErrorBox('重命名产物绑定失败', error.message); app.quit(); })

//当所有窗口都被关闭后退出
app.on('window-all-closed', () => {
  // 在 macOS 上，除非用户用 Cmd + Q 确定地退出，
  // 否则绝大部分应用及其菜单栏会保持激活。
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('activate', () => {
  // 在macOS上，当单击dock图标并且没有其他窗口打开时，
  // 通常在应用程序中重新创建一个窗口。
  if (!quitting && BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})

//设置任务栏快速任务
function SetDockerTasks(){
  app.setUserTasks([]);
}
//注意，快速任务在acrylic window下单独配置
// 您可以把应用程序其他的流程写在在此文件中
// 代码也可以拆分成几个文件，然后用 require 导入。
