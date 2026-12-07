"""Exercise the existing-business form against the isolated localhost test app."""
import json
import os
import sys

from selenium import webdriver
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.chrome.service import Service
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import Select, WebDriverWait


def exercise(driver, fixture):
    origin = "http://127.0.0.1:3197"
    driver.set_page_load_timeout(50)
    driver.get(origin + "/api/test-env")
    name, value = fixture["cookie"].split("=", 1)
    driver.add_cookie({"name": name, "value": value, "path": "/"})
    driver.get(origin + "/businesses")
    wait = WebDriverWait(driver, 35)
    manage = 'button[aria-label="' + fixture["code"] + ' 관리"]'
    dialog = '[role="dialog"][aria-labelledby="modal-title"]'
    support = 'select[aria-label="국고지원여부"]'
    refresh = 'button[aria-label="건강디딤돌 조회"]'

    def button_inside(label):
        return driver.execute_script("""
            return Array.from(document.querySelectorAll(arguments[0] + ' button'))
              .find(button => button.innerText.trim() === arguments[1]);
        """, dialog, label)

    def open_detail():
        wait.until(lambda browser: browser.find_element(By.CSS_SELECTOR, manage)).click()
        wait.until(lambda browser: browser.find_element(By.CSS_SELECTOR, dialog))
        for label in driver.find_elements(By.CSS_SELECTOR, dialog + " label"):
            if label.text.strip() == "수동 수정":
                return label.find_element(By.CSS_SELECTOR, 'input[type="checkbox"]')
        raise AssertionError("수동 수정 checkbox missing")

    def choose(value):
        Select(driver.find_element(By.CSS_SELECTOR, dialog + " " + support)).select_by_value(value)

    def finish(label):
        wait.until(lambda _: button_inside(label)).click()
        wait.until(lambda browser: not browser.find_elements(By.CSS_SELECTOR, dialog))

    def row_summary():
        return driver.execute_script("""
            const row = document.querySelector(arguments[0])?.closest(".growable-row");
            return row ? {text: row.innerText, refresh: !!row.querySelector(arguments[1])} : null;
        """, manage, refresh)

    period = f'{fixture["year"]}년 {fixture["period"]}'
    year_filter = '//span[normalize-space()="측정년도/주기"]/following-sibling::div'
    current_period = wait.until(lambda browser: browser.find_element(By.XPATH, year_filter + "/button"))
    if current_period.text.strip() != period:
        current_period.click()
        driver.find_element(By.XPATH, year_filter + f'//li[normalize-space()="{period}"]').click()
    wait.until(lambda _: row_summary() and "비대상" in row_summary()["text"])
    assert not row_summary()["refresh"]

    checkbox = open_detail()
    checkbox.click()
    assert driver.find_element(By.CSS_SELECTOR, dialog + " " + support).get_attribute("value") == "비대상"
    finish("저장")
    checkbox = open_detail()
    checkbox.click()
    choose("")
    finish("취소")
    checkbox = open_detail()
    checkbox.click()
    choose("")
    checkbox.click()
    finish("저장")
    assert "비대상" in row_summary()["text"] and not row_summary()["refresh"]

    checkbox = open_detail()
    checkbox.click()
    choose("")
    finish("저장")
    wait.until(lambda _: row_summary() and "미확정" in row_summary()["text"] and row_summary()["refresh"])
    checkbox = open_detail()
    checkbox.click()
    assert driver.find_element(By.CSS_SELECTOR, dialog + " " + support).get_attribute("value") == ""
    finish("취소")
    wait.until(lambda browser: browser.execute_script(
        'return document.querySelector(arguments[0])?.closest(".growable-row")?.querySelector(arguments[1]);',
        manage, refresh,
    )).click()
    wait.until(lambda browser: browser.find_element(By.CSS_SELECTOR, '[role="dialog"][aria-label="건강디딤돌 작업을 처리하고 있습니다"]'))
    print("브라우저 ON만·취소·OFF·수동 해제·재열기·파란 새로고침 PASS")


if __name__ == "__main__":
    fixture = json.load(sys.stdin)
    options = Options()
    options.page_load_strategy = "eager"
    options.add_argument("--headless=new")
    options.add_argument("--window-size=1600,1200")
    options.add_argument("--disable-background-networking")
    options.add_argument("--no-proxy-server")
    options.add_argument("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1")
    service = Service(os.environ["NATIONAL_SUPPORT_CHROMEDRIVER"], service_args=["--disable-build-check"])
    with webdriver.Chrome(service=service, options=options) as browser:
        exercise(browser, fixture)
